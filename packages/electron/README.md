# Yuri Desktop

Electron desktop runtime for Yuri on macOS, Windows, and Linux.

This package owns the native shell: windows, menus, deep links, native notifications, auto-updates, host switching, SSH connections, tunnel helpers, and packaged desktop builds. The web UI and Yuri server logic still live in `packages/web` and shared React UI lives in `packages/ui`.

## Tests

Tests that launch real Electron are temporarily marked `test.skip`, including
IndexedDB, Dock and evidence fixtures. Node-only and mocked Electron tests remain
enabled, including those sharing an evidence test file. Fixture code is retained.
Window-restore evidence can be explicitly enabled with
`YURI_WINDOW_RESTORE_EVIDENCE=1`; it exercises the real preload and the first
window's splash-to-app transition in HMR and bundled modes.

## How It Runs

On the first launch of a fresh macOS profile, Electron presents the native
setup window before creating a workspace. The guide owns OpenCode setup and the
five-act tour. Main verifies that the local OpenCode service is ready and saves
the Host choice before opening the workspace. A remote Host can be selected in
the OpenCode setup screen and uses the existing connection and authentication
flow. Closing an unfinished guide leaves the setup pending for the next launch.
The workspace takes the completed local guide's chat action once it is ready.
When the command palette opens the guide later, Main binds it to that window's
Host, closes it on owner navigation or Host changes, and returns a chat action
only to that owner. This feature requires an updated desktop installer.

Remote Projects use `remote-hosts.mjs` as a process-local Host adapter injected
into the in-process backend. Its catalog belongs to this computer and is
independent of every window's active runtime. SSH initialization reuses the native
manager; explicit pairing provenance remains required for Relay fallback. Native
settings changes reconcile the server-owned gateway without a background poll.
Before loading any window, native in-process startup validates the saved local
desktop bearer and replaces missing, invalid or non-local credentials through the
backend controller. It saves the result in the existing local credential setting;
passwordless UI-session success alone is not Remote Project authorization. Valid
local credentials are reused, and Relay pairing grants remain separate. This
startup fix requires an updated desktop installer and backend.
Aggregate admission uses the manager's `ensureConnected`: it awaits any complete
in-flight initialization, reuses a live Ready session only when its normalized
SSH configuration still matches (accounting for the persisted chosen forward
port), and otherwise initializes normally. Thus directory reads after verified
admission do not disconnect and bootstrap that same ready tunnel again. Explicit
instance switches still use the normal `connect` pipeline described below.
During aggregate SSH preparation, the adapter temporarily observes the native
manager's per-instance status and projects only allowlisted checking/installing/
updating/starting/connecting phases. It unsubscribes on success or failure; raw
SSH details, paths and credentials never enter aggregate Host status. This phase
projection requires an updated desktop installer.
The backend owns credentials, remote references, partitioned summaries and real
HTTP/terminal/preview forwarding; renderers receive only public host descriptors.
See `../web/server/lib/remote-hosts/DOCUMENTATION.md`. The adapter and host-aware
notification routing require an updated installer, not UI OTA alone.

Desktop notifications with a stable instance identity deduplicate across windows
by instance/session/event. A Remote Project notification retains Hub/Host identity
when navigating. Different physical runtimes never suppress one another.

Assistant Mini Chat session-card handoff carries the full
`target: {hubId, hostId, instanceId}` with raw directory/session ID into a main
window on the same Hub. Cold URLs and warm events preserve that authority;
incomplete targets fail instead of opening a local same-ID session. Window restore
retains only the allowlisted remote coordinate query fields and strips credentials
and arbitrary query/hash data. The explicit
`YURI_ASSISTANT_MINI_CHAT_EVIDENCE=1` Vitest fixture exercises native HMR/bundled
handoff; ordinary package tests leave it skipped. This main-process extension
requires an updated desktop installer.

Desktop starts the Yuri web server in the same Electron main process. There is no separate sidecar subprocess for the Yuri server.

Assistant/Summary inference still uses the external OpenCode service. The web
package builds a self-contained LLM bridge bundle and copies its bytes out of
ASAR to a temporary plugin Location. No embedded OpenCode host or global config
mutation is introduced. See `packages/web/server/lib/llm/DOCUMENTATION.md` for
provider/authentication limits; packaged startup remains a separate validation.

`main.mjs` uses `desktop-backend.mjs` to load the selected OTA backend or the installed `@yuriai/web/server/index.js`, then calls `startWebUiServer()`. The Electron window loads the UI from the local server in development, or from the selected OTA/builtin assets in packaged builds.

Opaque main/Mini Chat windows and the dark native title-bar overlay use Cursor's
`#1a1a1a` backdrop, matching the shared UI's default dark surface. Vibrancy keeps
its transparent native backdrop; saved renderer theme choices remain authoritative.

The preload bridge exposes desktop-only APIs to the web UI through `window.__YURI_DESKTOP__`. Privileged commands are checked in `main.mjs`, not only in the UI. The binary-path probe samples at most 8 KiB before a non-image binary file opens through the system handler. It shares the Web-owned `fs/binary-file.js` classifier: a UTF-8 code point split by a non-EOF sample is text, while NUL, invalid UTF-8 and incomplete UTF-8 at EOF remain binary.

The local-only `desktop_is_directory_path` command lets transcript links identify
directories before opening them in the system file manager. It requires an updated
desktop installer; remote instances cannot inspect local paths through this command.

The GitHub Star prompt is available in primary Electron windows connected to the
local runtime. After five distinct successful turns in the focused conversation,
the renderer waits for a quiet window and checks whether the local GitHub CLI
account has already starred `yee94/yuri`. The click runs the fixed Star request
or opens the repository in the system browser, including when the CLI fails.
An existing star, a successful action, or “Don’t show again” closes the prompt
persistently in that desktop UI profile. Main gates the bridge to the local
application frame, and actions require a focused window. The capability needs
an updated desktop installer. Older installers and browser, mobile, and VS Code
clients do not offer the prompt.

Startup uses the transparent `icons/source/yuri-mark-black.svg` silhouette, matching the web startup SVG at 120 × 120 CSS pixels centered in the viewport. The web progress indicator is positioned below the logo without participating in centering, so showing progress does not move the mark. Restoring a remote window shows a localized connecting-to-remote-instance status below the mark, both on the native splash and while the web UI initializes. Keep the native and web splash geometry and default theme colors aligned.

Packaged UI and local backend resources may be replaced by a verified desktop OTA directory under `userData/ota`. `desktop-ota.mjs` owns download, channel selection, atomic staging and next-launch activation. New backend-bearing bundles are activated without an automatic rollback: invalid active resources fail startup and require reinstall. Packaged pages use `yuri-ui://app`; the startup migration below imports the previous origin before the UI loads. Main, preload and dependencies remain installer-owned. `desktop-backend.mjs` loads the selected backend in-process and resolves its dependencies from the installed web package using synchronous Node module hooks; file grants use that same backend module instance. Config-sync modules shared with the shell and local dictation workers remain installer-owned and fingerprinted. `packages/web/server/lib/zip-assets.js` owns the bounded archive codec using the existing web-package ZIP dependency. The first migration requires a new installer with this backend loader; subsequent compatible UI/backend releases can use OTA.

Desktop instance switches revalidate the target's authentication before committing the runtime endpoint. Direct probes verify service compatibility and `/auth/session` with the saved client credential; Relay probes verify `/auth/session` over the pinned E2EE tunnel and hand that authenticated tunnel to the runtime. Cached connected badges remain display snapshots. A direct authentication failure triggers Relay fallback when available; failed authentication on every candidate preserves the current instance and reports authentication required.

SSH connections do not authorize Relay fallback. Remote Relay hosting/status is not pairing consent: SSH bootstrap only stores its forwarded endpoint and SSH credential. Stored SSH mirror hosts expose Relay only with explicit `connect-link` pairing provenance; legacy auto-discovered descriptors are filtered on read/write and removed on the next SSH update. Explicitly paired credentials and Relay identity are preserved during SSH updates. Restart restoration and reconnect therefore remain SSH-only until pairing is authorized. This main-process policy requires an updated installer.

Explicit instance switches from the client-owned UI, new windows for a saved host ID or saved URL, and fresh default-host launches pass saved SSH targets through the local client's SSH manager, including Relay-paired targets and targets with a live Ready session. These entries run the normal connect/bootstrap pipeline: managed bootstrap includes installation/version alignment and runtime checks; external SSH mode retains its probe-only policy. Only saved-window restoration tries existing authenticated direct/Relay transports before initialization. If both transports fail, restoration performs one normal SSH initialization and retries with the newly persisted endpoint and credentials. A client-owned application main frame may initialize a saved SSH target even when its current runtime or GUI plugin document is remote/window-only. This narrow saved-host operation does not grant SSH configuration, filesystem, shell, or native-plugin privileges to that document. Remote-origin documents still cannot initialize SSH; subframes and preview/API documents cannot invoke host-switch/window initialization. Preparation failure blocks navigation/window creation and concurrent connects share one attempt. These main-process changes require an updated installer, not UI OTA alone.

Managed SSH bootstrap discovers registered daemons through `yuri status --json` and confirms each live runtime before choosing a retained `ssh-remote` Host. Within the remote user's CLI data scope it consolidates SSH-managed daemons, preserving manually launched web and desktop runtimes. A matching running version with valid in-memory/configured credentials is reused even without a preferred port. Missing credentials after desktop restart or a stale running version requires a verified stop and replacement on the same port; credentials are not persisted for reuse. Package upgrades drain managed daemons before replacing installation files. Exception: when a registered portable (`download_release`) release is older than the client, bootstrap reuses or starts the installed release so the session becomes Ready immediately. Then, in the background, it installs the client's release beside it (`versions/<version>` plus an atomic `current` switch) and rebuilds the SSH session with `preserveRemote`, so the normal version check replaces the old daemon on its existing port. SSH status carries `backgroundUpdate` (`running` / `failed`). A failure keeps the old daemon serving. The sidebar background tasks show the failure with a notification and a Retry action (`desktop_ssh_background_update_retry`, local renderer only). npm/Bun installs replace files in place and stay blocking. Shutdown uses `yuri stop --port ... --json`, whose registry/PID checks and signal fallback work with password-protected Hosts. Discovery or shutdown failure blocks replacement rather than adding another database writer. A failed install leaves the old daemon stopped and surfaces the error for retry. External SSH mode remains probe-only. These lifecycle fixes are installer-owned.

New UI- and session-skill-created SSH entries use `download_release` for the self-contained Linux
x64/arm64 distribution (glibc 2.36+). It supplies private Node, precompiled native
modules and OpenCode without installing npm/Python/compiler or changing the
system Node. The packaged Web installer verifies checksums/native readiness,
retains old releases and switches `current` atomically; `ssh-portable.mjs` owns
the shell integration. `ssh-runtime.sh` binds the portable launcher and OpenCode,
never adding private Node to login PATH. Stored npm/bun selections retain their
existing installation/ABI-repair path. macOS SSH targets retain the previous
Node/package-manager path even for new default entries; portable releases are
Linux-only. `upload_bundle` is explicitly unsupported
rather than silently running a package manager. Portable native failures do not
trigger target-side compilation. This SSH extension requires a new desktop
installer, not UI OTA alone. See `../web/scripts/portable/DOCUMENTATION.md`.

For Relay-paired hosts, direct probes must first obtain an exact `/health.serverId` match without sending credentials. Missing identity, malformed JSON, redirects, failed health requests and mismatched computers cannot qualify as a usable direct transport; startup restore and background candidate refresh retain Relay instead. Explicit direct-only hosts keep their compatibility/authentication probe. This gate is installer-owned Electron main code, so a UI/backend OTA alone cannot update it.

Renderer local-instance checks use the active Host/Relay identity before URL comparisons. A Relay virtual loopback origin never qualifies as the local machine. Remote windows do not inherit unscoped local storage through immutable preload URLs, and their transcript cache uses IndexedDB rather than the local-only HTTP/SQLite backend. Yuri filesystem and session-wrapper requests resolve route paths through the current runtime, alongside SDK calls, rather than retaining the startup HTTP origin.

### Window session restore

Main persists each primary window's saved Host ID, credential-free product route,
normal bounds, maximized and fullscreen state in `desktopWindowStates`. Preload
reports committed runtime changes; main accepts only the trusted main frame and
validates the endpoint against the saved Host or its Relay transport. Credentials
and arbitrary query/hash parameters are never copied into window state. The
explicit default Host preference remains independent of the last window instance.

Normal launches restore these windows instead of selecting the local/default Host.
All saved windows are created with their own geometry and startup splash before
local backend startup or remote probes. Each splash uses that window's saved Host,
so remote windows show their connecting status without briefly loading the local
runtime. Once the local UI/backend is ready, saved targets resolve concurrently;
a slow SSH probe or initialization does not delay another window's navigation.
Closing a pending window or quitting discards its late restoration result.
Direct-only SSH targets first probe their saved authenticated endpoint and reconnect
before navigation only if it is unusable. Relay selection remains renderer-owned
and authenticates the tunnel before committing it, using that window's boot target,
never another window's default. Failed direct/Relay restoration re-enters local SSH
initialization once, then retries transport selection; generation checks discard
late probes and initialization results after a runtime switch. The web startup gate
waits for this bounded recovery rather than rendering the local runtime after ten
seconds. Transport and SSH command timeouts remain owned by their respective
modules. Exhausted recovery renders the remote-unavailable screen. An unavailable
or deleted target retains its recovery state instead of silently becoming local.
New windows (menu or `desktop_new_window`) always open on the local Host, whatever
the source window or the global default Host. Remote Hosts open in a new window
only through an explicit choice (`desktop_new_window_for_host` /
`desktop_new_window_at_url`). Opening, switching to or restoring an SSH Host reuses a ready session
(`ensureConnected`) instead of forcing a reconnect, because every SSH bootstrap
mints a replacement `desktop-local` client token that revokes the previous one.
After a reconnect or re-mint, the ready SSH status makes each window bound to that
Host adopt the stored token without reloading. A window whose token is still
rejected calls `desktop_ssh_host_token_refresh`, which re-mints with the in-memory
session password only when the stored token fails its probe; SSH windows never
show the UI password prompt for the ephemeral remote password and fall back to a
reconnect screen instead. A window is treated as SSH-bound by its `host:` runtime
key or, after a reload drops that key, by its endpoint matching a saved SSH Host
tunnel. The reconnect screen names the Host, explains that no password is needed,
and offers a retry plus the local SSH instance manager.

On OS resume the shell probes every ready SSH tunnel end to end (`/health` with a
timeout, a few attempts) because a forward whose SSH link died during sleep still
accepts local TCP connections and passes the monitor. Only unresponsive tunnels
are rebuilt, with `preserveRemote` so the remote Yuri server, its running
sessions and its in-memory UI password survive and the reconnect reuses it.
Startup/quit snapshots cannot overwrite the session with partially opened/closed
windows, and shutdown waits for the final settings write. Legacy settings without
`desktopWindowStates` retain single-window geometry/default-Host behavior. An
explicit `YURI_SERVER_URL` still overrides instance restore. Mini Chat windows are
not included. These main/preload changes require a new installer.

Preload synchronously reads the current main-owned window snapshot before app
modules run. The initial splash window's immutable process arguments are only a
fallback, not the restored endpoint or boot outcome. The snapshot is returned
once, only to the owned main frame: local app documents receive runtime auth;
saved remote app documents receive only their API URL and boot outcome. Preview
pages, subframes and window-only documents cannot obtain runtime credentials.

Window-only application documents may report a validated saved Host/endpoint
commit without regaining native privileges. Their instance switcher avoids SSH
polling and uses the local client's saved-host preparation before transport selection. Native instance management
opens `/settings/remote-instances` in a separate local window; returning to local
performs a full document navigation with main-owned local credentials, never a
soft permission reset. File/Shell/SSH/configuration IPC remains restricted in the
old document. Remote-host device/pairing APIs still address the selected runtime.

`desktop_hosts_get` includes read-only `sshHostIds` for saved mirror hosts, derived
from native SSH configuration. This lets remote/window-only renderers retain and
identify SSH rows without granting `desktop_ssh_instances_get` or exposing SSH
commands, passwords, or configuration. The metadata requires an updated installer;
the UI still retains the active remote entry on older installers.

Window titles include the saved SSH/Host label (the configured nickname, otherwise
the SSH destination) alongside the active project and Yuri. Runtime identity wins
over loopback/Relay URL matching, and switches update the title without waiting for
window focus. Labels and native titles also update on macOS.

Saved-host windows load the client-owned UI in both HMR and bundled modes; only
their API runtime changes. Development windows must not load remote HTML merely
because the selected backend is remote. Explicit `YURI_SERVER_URL` retains its
separate development override behavior.

## Browser execution network

`browser-relay-network.mjs` and `browser-socks-gateway.mjs` adapt the shared GUI
TCP channel to Chromium SOCKS5. Despite the bridge's Relay name, direct/SSH
remote runtimes and Remote Projects use it too. The renderer chooses the
session's Host-scoped route; main receives opaque bytes, not credentials or
target URLs with Yuri auth. Client-local sessions use their normal direct
Browser partition. Web clients never request this capability.

Each remote Browser owns an in-memory partition configured before guest creation
with SOCKS5 and `<-loopback>` (including IP literals). The app session is untouched.
Main gates IPC to the trusted application main frame, rejects cross-window
partition attachment and strips guest preload/Node capabilities. Navigation,
renderer loss and release close owned guests and TCP streams; the dead partition
never switches back to DIRECT. There is no old Browser iframe-proxy fallback.
Main/preload changes require a new installer.

`YURI_BROWSER_NETWORK_EVIDENCE=1` enables `scripts/browser-network-evidence.test.mjs`:
real Electron preload/session/webview under loopback HMR and bundled-scheme
origins, HTTP, 256 KiB upload, cross-port WS, HTTPS, localhost/IPv4/IPv6,
post-release failure and unchanged application networking. The fixture uses
real GUI auth/Origin gates but does not render the entire application.
Remote Host direct/real E2EE Relay coverage lives in Web `remote-hosts/routes.test.js`.

## Leased image disk cache

`image-disk-cache.mjs` owns the optional `imageCache` preload capability. Shared UI authorizes the file and requests its SHA-256 through the active runtime's stat API, then keys bytes by stable runtime/credential scope and content fingerprint (no session/path partition). Downloaded content is hash-verified before commit; only an opaque key and bounded chunks cross IPC. Old Hosts retain the previous path/size/mtime compatibility key. Completed files live in `userData/image-cache-v1`, not IndexedDB. The existing `yuri-asset://cache/<opaque-id>` handler supports repeated/concurrent reads, while the older `stream` host remains a one-use progressive stream. The local-sender-gated `image-cache:clear` IPC purges cached bodies and leases on credential invalidation/logout; normal endpoint switches keep durable bytes. That clear capability requires the updated installer.

Cache limits are 256 MiB / 128 entries, 32 MiB per image and 512 KiB per IPC write. Reservations include incomplete uploads. Native leases are owner-window checked; UI unmount releases the lease but retains the completed file. LRU evicts only entries with neither leases nor active protocol readers, and capacity exhaustion fails rather than deleting pinned resources. Window navigation/destruction releases its leases and deletes partial uploads. Complete entries survive restart; startup removes incomplete/orphan files and validates metadata. A failed stat or a file changed during transfer never commits a reusable entry. Native cache capability changes require an installer. Without disk caching, the shared image owner persists verified bodies to IndexedDB and materializes independent native streams or browser Blob URLs for both inline and preview consumers. HTTP/data/blob sources already supplied by callers remain direct.

Image-cache, virtual-asset and preview-gateway IPC authorize the current application main frame independently of GUI plugin `window-only` restriction and the selected local/remote/Relay runtime. These presentation bridges accept opaque keys/IDs and bounded bytes, not local file paths or credentials; cache lease ownership, byte limits and preview gateway ownership remain enforced. Remote documents, same-origin preview/API documents, subframes and stale frames are rejected. Loading a window-only GUI bundle must not break images or front-end file/report previews. It still revokes native plugin execution/IPC and privileged filesystem, Shell and settings access. This gate fix is installer-owned; UI/backend OTA alone cannot change it.

Application document checks include `/plugins/<pluginId>/<pageId>` in both HMR and packaged UI. Opening or reloading an independent plugin page must retain GUI activation, window-only fallback and presentation IPC eligibility under the existing origin, frame and runtime checks. Route admission is installer-owned, so updating only a plugin or UI/backend OTA cannot repair an older shell's route allowlist.

`scripts/image-cache-evidence.test.mjs` builds the production shared image Hook and runs it in real Electron with the native protocol/IPC/disk implementation. It compares one-use native streaming with cached loads for four 5 MiB PNGs, simultaneous previews and ten remounts, counting downloads/bytes and measuring decode-ready latency. Set `YURI_TEST_EVIDENCE_DIR` to retain `result.json`. This is a controlled-network image lifecycle benchmark, not whole-transcript navigation or phone performance evidence.

## Shutdown Lifecycle

Authenticated remote clients can use the Host-owned `/api/system/update` GET/POST
over direct HTTP or Relay. `host-update.mjs` adapts the existing OTA/installer
chain; main injects it into the in-process server. Read-only checks do not select
a channel or invalidate staged downloads. Accepted remote operations share the
desktop updater's exclusion gates and use the normal graceful shutdown before
relaunch/install. See `../web/server/lib/host-update/DOCUMENTATION.md` for plans,
beta/rollback, durable status, authorization and CLI support limits. This native
injection requires a new desktop installer; UI OTA alone cannot add it.

When the shared OTA decision requires a new shell, `desktop-installer.mjs` uses `electron-updater` to download the complete installer in-app and calls `quitAndInstall` after the normal server shutdown. The generic feed is pinned to that exact GitHub release's `full*.yml`, never to a mutable latest feed. Beta eligibility and explicit stable downgrade permission come from the shared decision. Downloads do not install automatically on ordinary quit, and changing the selected update invalidates the install action. One updater serves every window: concurrent checks and downloads coalesce onto the in-flight operation instead of rejecting with an "in progress" error, and a check issued during a download reports the live download state. A failed or superseded operation releases the shared state so the next attempt retries.

OTA recovery is manual: clear `userData/ota` or install a newer shell version. Reinstalling the same shell version alone preserves the OTA selection and does not clear a failed bundle.

Desktop OTA archives preserve both `packages/web/server` and `packages/web/shared`
under `desktop-backend`, keeping backend-relative shared imports intact. The
release archive regression test extracts the generated ZIP and imports the real
backend through the desktop loader with installer-owned dependencies.

The default local OpenCode connection uses the official shared background service. Desktop shutdown stops the Yuri host, watchers and connections but leaves that OpenCode service running, so the next launch and official Desktop/TUI clients can reuse it. Shared startup failure is surfaced for retry without a private-process fallback. Automatic macOS/Linux CLI discovery follows the interactive login-shell PATH unless explicitly overridden. In-app upgrades run the selected global CLI's own `upgrade` command and restart the service through that same entry path; owned-cache installations continue using the cache installer. The managed-child shutdown behavior below applies only to explicitly selected private runtimes.

Electron owns the in-process server handle. Normal quit, relaunch, vibrancy relaunch, update installation, and `SIGINT`/`SIGTERM`/`SIGHUP` share one shutdown promise and await `serverHandle.stop({ exitProcess: false, forceCloseConnections: true })` before Electron exits, relaunches, or applies an update. Desktop teardown stops accepting connections, runs `closeAllConnections`, then destroys remaining **server-owned** sockets (including upgraded WS/SSE that Node leaves open) so the HTTP `close` callback fires without the 10-second `SHUTDOWN_TIMEOUT` stall. Managed OpenCode stop is owned entirely by the in-process child handle `close()` (SIGTERM then SIGKILL on that handle). There is no post-stop detached killer of a pre-captured numeric pid; orphan recovery stays with the managed-process reaper. Port release is probed and reported only — never mass-killed by listener. This closes the message queue service and SQLite resources; SSH sessions also stop during the same teardown.

On macOS, `quit-shortcut.mjs` owns double-press `Cmd+Q`: the first press shows a
localized, non-focusable hint; a second distinct press in the same window within
two seconds uses the normal graceful shutdown without a confirmation dialog,
including when schedules are enabled. Key auto-repeat never confirms. Timeout,
another key, focus loss, navigation or window destruction cancels the pending
press and hint. Main handles input independently of the connected local/remote
runtime; preload renders the hint with existing popup theme tokens. Explicit
menu/Dock quit retains the scheduled-work risk confirmation. Updates/relaunches
remain outside the shortcut guard. This main/preload change requires an updated
desktop installer; UI/backend OTA alone cannot add it.

### GUI plugin menu shortcut arbitration

Windows without plugin claims skip shortcut parsing and native menu writes on
key events, including after the last claim is released. Lifecycle tracking remains
window-scoped so an old document cannot reclaim a shortcut during navigation.

`menu-shortcuts.mjs` owns the optional preload `menuShortcuts.claim(combos)` and
`fallback(combo)` bridge. Shared UI publishes only plugin-winning normalized
bindings. Main compiles them into a bounded per-window key set (at most 4096,
128 characters each); each `before-input-event` independently calls
`setIgnoreMenuShortcuts` with the match result. It never prevents or synthesizes
renderer events. Unmatched keys immediately restore native accelerators, other
windows remain unchanged, and the existing Cmd+Q double-press guard stays reserved.

When a plugin synchronously returns false, shared UI tries its built-in chain
first, then may request native fallback if still unhandled. Fallback consumes
only that window's most recent claimed real keyDown once, within one second,
while focused. It invokes the existing registered menu item (including native
Minimize/Cocoa editing roles), not a second renderer key event. Missing, disabled
or unregistered actions return false. Claim replacement, focus loss and document
navigation invalidate pending fallback; main-document navigation, renderer crash
and destruction release claims. Same-document routing preserves claims.

Only owned application main documents may call this bridge: local HMR/bundled
app pages, window-only plugin documents, and the current saved remote-runtime app
page. Preview/API documents, subframes, stale frames and arbitrary remote HTML
are rejected in main. This does not grant native plugin, file, Shell, SSH or
settings privileges. Web, VS Code, hosted/Capacitor mobile and old Electron
installers omit the optional capability. Main/preload changes require a new
desktop installer, not UI/backend OTA alone.

`YURI_MENU_SHORTCUT_EVIDENCE=1` enables
`scripts/menu-shortcuts-evidence.test.mjs`: real preload/IPC, HMR and bundled
origins, one renderer key event per press, Cmd+Q guarding, actual native minimize
fallback, unmatched-key reset and preview rejection. Its synthetic
`sendInputEvent` does not exercise OS accelerator dispatch; physical-key/menu
acceptance and Windows/Linux runtime verification remain separate.

## Deep-link compatibility

External project/session links (`project`, `open-project`, `new`, `new-session`, `session`) target a primary local-runtime window, regardless of focus or main-window order. If none exists, main creates a local window with local credentials, waits for loading to finish, then delivers the action and focuses it. Remote/Relay and Mini Chat windows are excluded; saved default-host choices do not control these links. Host/connect links retain their explicit host behavior. This routing change requires an updated desktop installer.

External `session` links are first located by id across open workspace windows (`session-link-probe.mjs`). Main asks every non-Mini-Chat, non-window-only window, including direct Host and Relay windows, whether its own runtime's session index knows the id; loading windows are asked after `did-finish-load`, and each probe times out after 4 seconds. Only the probed window's main frame can answer its request ID. If exactly one runtime owns the id, that window is focused and receives `yuri:open-session-link` with the owning directory. Several owning runtimes are ambiguous and open nothing. A miss, an ambiguity or an unanswered/failed probe falls back to the local-runtime window above with `probe: 'ambiguous' | 'unconfirmed'`, so a failed window never masquerades as an authoritative miss. The newest link supersedes older probes. Closed saved Hosts are not probed. `new-session` and `open-project` are path-scoped and never probed; internal session navigation (Mini Chat, notifications) keeps its explicit target. The bridge is installer-owned: older shells keep local-runtime-only routing.

New links use `yuri://`. Packaged OS registration and runtime handlers also accept `openchamber://` and `openchambery://` as receive-only aliases, including cold-start arguments, second-instance arguments and macOS `open-url`. They share the same route handling and pairing-v2 validation; payloads are not rewritten, expired pairing secrets stay invalid, and retired v1 credential links remain rejected. An updated installer is required to register schemes; UI OTA alone cannot do this. When old and new applications coexist, the OS/default-app selection determines the recipient of a legacy scheme.

## Remote desktop

`remote-desktop.mjs` injects a Host-owned remote desktop adapter into the in-process server. The mobile Projects plus menu opens the connected Host's primary display. macOS supports capture and Quartz input after Screen Recording/Accessibility permission and explicit local enablement; other desktop platforms and CLI Hosts explicitly report unsupported. Authenticated connections start directly without a per-connection confirmation or visible sharing window. The hidden capture renderer has its own nonpersistent session, no Node integration, and sender/frame-gated IPC; remote runtime pages cannot invoke it. WebRTC is preferred, with bounded JPEG-over-runtime-WS fallback when no ICE route is available. See `../web/server/lib/remote-desktop/DOCUMENTATION.md` for authentication, limits, configuration and validation gates.

The native-only `remote-desktop-approvals.json` retains the enable preference; legacy `clients` approval entries are preserved but no longer consulted or written. Device authentication and pairing revocation remain owned by the server. Close the mobile remote view, turn off the local setting, or revoke device pairing to stop control. No app-owned always-on-top sharing UI or Stop/Forget IPC is created; macOS's own capture indicators and permission UI are not suppressed.

Remote desktop defaults **off**, including for existing remembered devices. Enable it from the local desktop app's Settings → Remote instances → Remote desktop after completing Screen Recording, Accessibility (including the input helper), and helper-installation checks. Permission actions open fixed macOS Privacy panes; returning to Yuri or selecting Check permissions again refreshes the check. A newly granted permission may require an app restart. Setup/status/enable IPC is restricted to the trusted main desktop frame, never remote runtime pages. The native preference and WS upgrade gates both reject disabled access. Startup rechecks app/helper/system permissions without prompting. Turning off immediately cancels pending startup and stops active capture; if saving the off preference fails, this app run remains blocked and the UI reports the failure.

The 15-second startup deadline covers permission checks, screen enumeration, capture loading and input-helper readiness. Abort/timeout releases the capture slot immediately, including a hung native call; late results are fenced from new sessions. A screen-source mismatch, helper probe failure or capture timeout remains retryable instead of being mislabeled as missing permission. The client reconnects transient failures and resumes on foreground; an explicit local disable stays terminal. Native failures log only stage/code and permission flags. The native startup changes require an updated installer; shared UI/backend OTA cannot replace the installed adapter.

After authorization, each pending/active capture owns a `prevent-display-sleep` blocker and invokes `/usr/bin/caffeinate -u -t 1` once before source discovery to wake the display without unlocking. macOS keeps enumerating a display that is off (and `CGDisplayIsAsleep` stays false) but captures it as black frames, so the wake is unconditional rather than gated on an empty source list. After a successful wake, discovery allows up to two seconds for an empty source list to recover within the existing startup deadline; a failed wake still captures an already enumerated display. A populated list missing the primary display still fails rather than selecting another screen. Wake/discovery cancellation, startup failure, disconnect and shutdown release the blocker and cancel the wake child/timer. `prevent-app-suspension` alone does not keep the display capturable, and `prevent-display-sleep` alone cannot wake an already sleeping display. Waking shows the lock screen when the Mac is locked; the lock screen itself is capturable.

`remote-desktop-capture.mjs` owns the isolated media lifecycle; `remote-desktop-quality.mjs` owns session-local encoder quality selection and exact JPEG duplicate detection. WebRTC starts with conservative encoder ceilings, steps down on sustained congestion and recovers slowly with measured headroom. A negotiated `view` message switches zoomed views to source-resolution priority (up to 2560×1440) at lower frame ceilings, retaining the current bitrate tier; Fit restores normal adaptation. Normal encoder tiers are normalized against their 1080p reference so a larger captured source does not raise the default 720p output or weak-network tiers. The backend must opt in when starting the adapter before the capture renderer advertises `ready.zoomQuality`, so an updated shell with an older OTA backend cannot accidentally advertise an unsupported wire command. JPEG keeps its existing decode-ACK gate but sends only changed encoded frames; a main-process send rejection clears duplicate history for retry. Zoom raises JPEG output to at most 2560×1440 at no more than 4 fps, retaining the 512 KiB cap. No UI setting or dependency is added. Media tuning uses no persistent cache or desktop-content logging. The owning remote-desktop documentation lists the profiles and feedback contract.

`scripts/build-remote-desktop.mjs` builds and ad-hoc signs the Swift input helper as a universal macOS executable during desktop dev startup and main bundling. The macOS installer includes it in `Resources/remote-desktop`, explicitly re-signs it with the installer identity, and packages the isolated capture HTML/preload and capture/quality modules beside the main bundle. These modules are installer-owned and shell-fingerprinted, not UI OTA assets. Native capture/input and signed helper permissions require a new installer and physical-device verification; the synthetic Chromium evidence test is not a real-desktop test. Its staged-asset run uses a synthetic 1440p canvas, real Chromium encoding, controlled stats feedback and a local receiver; it checks downshift/recovery, zoom/Fit resolution changes in WebRTC and JPEG, idle JPEG suppression, small changes, dropped-frame retry and ACK backpressure, not actual WAN latency.

## Main Files

| File | Purpose |
|------|---------|
| `main.mjs` | Electron main process, app lifecycle, windows, menus, deep links, native IPC handlers, updates, local server startup |
| `preload.mjs` | Safe bridge from the rendered UI to Electron IPC |
| `session-link-probe.mjs` | Per-window session-id probes and owner selection for external `session` deep links |
| `virtual-asset-protocol.mjs` | Opaque virtual image asset registry + `yuri-asset` streaming protocol helpers |
| `preview-loopback-gateway.mjs` | Relay Preview loopback HTTP gateway (`127.0.0.1` + ephemeral port) — dumb byte pipe to the owner renderer |
| `settings-store.mjs` | Process-local serialized `settings.json` read-modify-write shared by main, ssh-manager, and the in-process web settings runtime |
| `sync-run-store.mjs` | Append-only OpenCode config sync run records under `<dataDir>/sync-runs/` (not written into `settings.json`) |
| `direct-config-sync.mjs` | Direct Yuri host sync over HTTP `/api/yuri/config-sync/*` (`host:<id>` targets) |
| Magpie config sync | Source discovery and native CLI provisioning/backup/restore are host-owned in `packages/web/server/lib/config-sync/magpie.js`; main/SSH/direct/Relay transfer the selected opaque payload. Missing target CLIs install on apply, never during preview. See the config-sync module documentation for discovery, native backup scope and partial-failure behavior. |
| `ssh-manager.mjs` | SSH host import, connection lifecycle, tunnel/port forwarding helpers; managed OpenCode config sync via shared `@yuriai/web/server/lib/config-sync` (plan/executor/generational backup) with per-target mutex and run records |
| `session-connections.mjs` | Local-session SSH setup adapter: atomic append/reuse, independent per-target setup receipts and Relay pairing through existing Host auth; no window switching or renderer IPC |

New local shared-service sessions receive the remote-connection reference and bound
helper through the built-in customization skill. The server admits only loopback,
service-authenticated, Host-bound session requests. Other runtimes and private/external
OpenCode do not receive this native adapter command. SSH setup accepts destinations
and ports (or saved IDs), not arbitrary options/passwords. Setup is asynchronous;
list receipts distinguish SSH readiness from configuration and gateway completion.
Failures remain per-target; sync/gateway failure preserves a ready SSH tunnel.
Installed local Magpie selects the Magpie path even without transferable config
(an explicit warning); otherwise setup transfers OpenCode credentials. A selected
remote gateway uses the headless CLI and an upserted `yuri-magpie` tmux session.
Pairing returns an expiring v2 link from the existing local/SSH Host API; it neither
redeems it nor gives an SSH-only saved host Relay fallback. These native changes
require an updated installer, not UI/backend OTA alone.

Relay config sync runs in the renderer (`packages/ui/src/lib/relay/relay-config-sync.ts`) because the E2EE tunnel client is UI-owned. Main process helpers pack/extract local tars (`desktop_relay_sync_pack_local` / `desktop_relay_sync_apply_local`) and append `relay:<serverId>` run records. `credentialPayload` carries versioned V2 credential bytes; `providerCredentials` carries metadata. Only the current credential API protocol is supported. Local credential operations use authenticated local-host HTTP so OTA backends resolve their own OpenCode service client. Identity is pinned to `serverId`; a changed fingerprint fails with `relay_identity_changed`.

SSH config synchronization filters file URLs/local paths from plugin declarations in configuration copies, retaining NPM versions and options. Push stages only configuration files; pull filters the remote POSIX archive locally before prepare. Source files and directory-selection semantics are unchanged. This integration is installer-owned.
| `scripts/electron-dev.mjs` | Desktop dev launcher with Vite HMR support |
| `scripts/build-web-assets.mjs` | Builds `packages/web` and stages UI assets into `resources/web-dist` |
| `scripts/prepare-opencode-cli.mjs` | Resolves latest stable OpenCode 2.x from npm platform packages (`@opencode/cli-<os>-<arch>`) and stages it into `resources/opencode-cli` |
| `scripts/bundle-main.mjs` | Bundles Electron main code into `dist-bundle/main.mjs` for packaging |
| `scripts/rebuild-native.mjs` | Rebuilds native modules against the Electron runtime |
| `scripts/package.mjs` | Runs `electron-builder`, with unsigned Windows builds when signing env is missing |
| `resources/` | Packaged web assets, icons, and macOS entitlements |

## Development

From the repo root:

```bash
bun install
bun run electron:dev
```

`bun run electron:dev` starts the web dev server with HMR, then launches Electron against `packages/electron/main.mjs`.

Useful variants:

```bash
bun run electron:dev:bundled
bun run type-check:electron
bun run lint:electron
```

`electron:dev:bundled` builds and uses packaged web assets instead of the HMR server. Use it when testing behavior closer to a packaged app.

## Packaging

From the repo root:

```bash
bun run electron:build
```

That runs, in order:

1. `build:web-assets` to build the web UI and copy it into `packages/electron/resources/web-dist`.
2. `prepare:opencode-cli` to resolve latest stable OpenCode 2.x, download/cache its npm platform package and copy it into `packages/electron/resources/opencode-cli`. CI resolves once per job and passes that version to cache, prepare and verify; local verification compares packaged binaries with the staged binary.
3. `bundle:main` to create `packages/electron/dist-bundle/main.mjs`.
4. `rebuild:native` to rebuild native modules for Electron.
5. `package.mjs` to run `electron-builder`.

Desktop installers keep UI assets only in `Resources/web-dist`; the web
dependency's `dist`/`public` and development files are excluded from ASAR. The
builtin backend remains in `app.asar/node_modules/@yuriai/web/server`, so the
installer also excludes the OTA-only `web-dist/desktop-backend` copy and its
metadata. OTA archives still contain their own backend and metadata, built by
`scripts/desktop-ota-assets.mjs`. SQLite runtime JS and native bindings remain
packaged; its C sources and intermediate object tree do not. The LLM bridge is
prebundled with tsdown; OpenCode core/AI and their build-only dependency graph
are not installed into the desktop production dependency tree.

Build output goes to `packages/electron/dist`.

Release CI injects `YURI_UPDATE_ORIGIN` from the verified `YURI_OTA_MIRROR_URL` repository variable before `bundle:main`. This origin is baked into the native main process; changing the hosted service alone cannot repair installers built with an empty origin. Release preflight validates both the Vercel authority and EdgeOne mirror before packaging. See `docs/RELEASING.md` for the shared endpoint variables.

macOS builds produce `dmg` and `zip` artifacts. Windows builds produce an NSIS installer. Linux builds produce an AppImage for the native x64 or arm64 host.

### Desktop profiles (release vs preview)

Packaging is profile-driven via `YURI_DESKTOP_PROFILE`. The default is **`release`**, which is what CI and `bun run electron:build` use. Nothing about preview is hardcoded into the production identity.

| Profile | How to build | Output | Identity |
|---|---|---|---|
| `release` (default) | `bun run electron:build` | `packages/electron/dist/` | `Yuri` / `dev.yuri.desktop` |
| `preview` | `bun run electron:build:preview` | `packages/electron/dist-preview/` | `Yuri Preview` / `dev.yuri.desktop.preview` |

#### Local builds should use Preview

When packaging Desktop **on a developer machine** (feature QA, assistant work, side-by-side with a store/installed app), use:

```bash
bun run electron:build:preview
```

Do **not** use plain `bun run electron:build` for routine local installs: that produces a release-identity app that collides with the production install (same `appId` / product name / single-instance lock) and can overwrite the same dock identity.

CI / GitHub Release workflows keep using the default release profile (`electron:build` / `electron-builder` without `YURI_DESKTOP_PROFILE`).

Preview builds:

- Use a **PREVIEW-badged dock/app icon** (`resources/icons/preview-icon.*`).
- Keep a **separate userData / single-instance lock**, so they can run next to the installed release app.
- Point **Yuri server data** at a profile-local directory (see isolation table below).
- Are safe to merge to main: release CI does not set the env var, so it still packages the normal product.

#### Runtime isolation (Preview vs installed release)

| Concern | Isolated in Preview? | Location |
|---|---|---|
| Electron app identity / dock icon | Yes | product name + PREVIEW icon + `dev.yuri.desktop.preview` |
| Single-instance lock | Yes | separate `userData` |
| Yuri server data (`settings.json`, `assistants.sqlite`, relay host claim, managed OpenCode bookkeeping, etc.) | Yes | `$userData/yuri-data` via `YURI_DATA_DIR` |
| Session index / message-queue SQLite | Yes | under Electron `userData` |
| Desktop local HTTP port | Effectively yes | stored in profile settings; binds a free port if the preferred one is taken |
| Shared OpenCode **process** | No by default | official service registration under the effective `XDG_STATE_HOME`; private mode is an explicit opt-out |
| **OpenCode session DB** (`opencode.db`) | **No** (shared with release / CLI) | default `~/.local/share/opencode` (or existing `XDG_DATA_HOME`) |
| OpenCode config / provider auth | **No** (shared with release / CLI) | default `~/.config/opencode` and auth under the shared data home |

Preview isolates **Yuri** app state so it can run beside the installed release app, but it reuses the machine’s normal OpenCode global config and session store. That means Preview and release/CLI see the same sessions, models, and auth. Avoid writing the same session from both apps at once if you run them together.

**Dev** (`electron:dev`) still isolates XDG under its own `userData` so HMR work does not write into the production OpenCode DB; it seeds auth/config once from the shared tree.

Dev and Preview always use their profile-local `yuri-data` and managed process registry, even when launched with inherited paths. A device paired to release keeps the release Relay identity. Pair development devices with the Dev or Preview app explicitly.

Regenerate preview icons after changing the production mark:

```bash
bun run --cwd packages/electron generate:preview-icons
```

Requires Pillow (`python3` + `PIL`) and, on macOS, `sips` + `iconutil`.

macOS packaged Dock icons prefer `resources/icons/Assets.car` (`CFBundleIconName=AppIcon`) over `icon.icns`. The Icon Composer source `resources/icons/AppIcon.icon` uses full-bleed light/dark neutral-gradient artwork; the system owns the outer shape, avoiding a second dark frame around an inset tile. Windows/Linux use a single light rounded tile without baked-in shadow or outer padding; legacy macOS ICNS retains transparent Dock spacing. `resources/icons/source` holds the canonical vectors and PNG exports. Run `generate:brand-icons`, `generate:preview-icons`, then regenerate the catalog:

```bash
bun run --cwd packages/electron generate:macos-icon
```

While running, the macOS Dock icon uses the light/dark PNG exports from `resources/icons/source`, following the app's native theme override, including the saved theme at startup. Explicit light/dark choices ignore OS appearance; only System mode follows it. Multiple windows share the existing process-wide native theme (the latest window theme update wins). Preview retains its PREVIEW-badged icon. Finder and the installed bundle retain the asset-catalog icon. This native behavior and its packaged PNG resources require an updated installer.

## Platform Notes

On macOS, two or more live app windows (including Mini Chat and hidden/minimized windows, excluding DevTools) disable native vibrancy. Main sends `yuri:vibrancy-ready` with `suppressed: true`; preload sets `data-yuri-vibrancy-suppressed`, and shared CSS paints each window with its own opaque theme tokens, even after theme changes or reloads. Closing back to one window restores vibrancy if enabled in settings. This is transient and does not change the saved preference.

Native macOS fullscreen also suppresses vibrancy for that window, using the default opaque theme background. Leaving fullscreen restores vibrancy only when enabled in settings and there is a single app window.

macOS packaging needs Xcode/build tools, a Developer ID Application certificate, and App Store Connect API credentials. Release workflows sign and notarize the DMG; local preview builds use the same signing configuration.

Windows packaging needs NSIS support through `electron-builder`. If no Windows signing env is set, `package.mjs` disables code signing and builds an unsigned installer.

Linux AppImages must be built natively. Set `YURI_TARGET_ARCH=x64` or `YURI_TARGET_ARCH=arm64` when packaging; the build rejects a target that does not match the Linux host. The same target selects the bundled OpenCode CLI, native Electron rebuild, and Electron Builder architecture. Linux identity is stable across architectures: executable `yuri`, desktop file `yuri.desktop`, icon `yuri`, and `StartupWMClass=yuri`.

After packaging, run `bun run --cwd packages/electron verify:linux-appimage`. The verifier extracts the final AppImage and checks its ELF architecture, desktop identity, Electron executable, pinned OpenCode CLI version and architecture, and all packaged native `.node` modules.

Running a packaged Linux AppImage requires FUSE (`libfuse.so.2`, typically `libfuse2` / `libfuse2t64` on Debian/Ubuntu). Without FUSE, start with `APPIMAGE_EXTRACT_AND_RUN=1`. Keep the AppImage on a writable path so in-app updates can replace it.

Desktop OTA writes only to userData on macOS, Windows and Linux. It does not replace the AppImage or signed application bundle. A shell/backend change requires downloading a full installer through the shared update decision's native target.

### Updater End-to-End Fixture

`bun run test:updater` covers OTA state transitions. Its real Electron relaunch fixture (`scripts/desktop-ota-evidence.test.mjs`) is temporarily skipped: it verifies assets are queued, the process PID changes, and the new window loads the new resources through `yuri-ui://`. Full signed installer, Windows and Linux runtime validation still requires those platform builds.

The package supports macOS, Windows, and Linux desktop features. Linux AppImage builds include in-app window controls and auto-update; system tray and launch-at-login remain macOS/Windows only. Some native discovery helpers are platform-specific. For example, app icon fetching and app filtering currently only work on macOS, while opening files in installed apps and installed-app discovery work on macOS and Windows (Linux returns an empty list without errors).

## Open SSH projects in editors

The header's Open in App toolbar supports local instances and saved SSH instances.
`ssh-editor.mjs` owns the editor allowlist and remote URL construction; main reads
the saved SSH command by host ID, reparses it, and opens the URL through Electron.
Both `desktop_ssh_editor_apps` and `desktop_open_ssh_in_app` remain local-page-only
IPC. No renderer-supplied command, URL scheme, app executable, or SSH credential is
used. This shell capability requires a new desktop installer.

The renderer queries capabilities by runtime/host identity and filters the locally
installed app catalog. SSH never falls back to opening a remote path as a local
folder. Copy Path copies the unmodified remote filesystem path, and remains
available even if no supported editor is installed (including Linux, where app
discovery is not implemented). Ordinary direct/Relay hosts without a saved SSH
instance have no toolbar. An SSH instance using Relay fallback retains its SSH
identity and can still hand off to an editor independently of the API transport.
Web, VS Code and mobile surfaces do not expose this native toolbar.

Supported handoffs (research: 2026-10-23):

| Apps in the existing catalog | SSH opening |
| --- | --- |
| VS Code / Insiders | `vscode[\-insiders]://vscode-remote/ssh-remote+authority/path`; Remote-SSH extension required |
| Cursor | `cursor://vscode-remote/ssh-remote+authority/path`; Cursor's Remote-SSH extension required |
| Windsurf | `windsurf://vscode-remote/ssh-remote+authority/path`; its own Remote-SSH implementation |
| Zed | Native `zed://ssh/[user@]host[:port]/path` |
| Wu | Native `wu://ssh/[user@]host[:port]/path` (Wu is a Zed fork and keeps the same link format) |
| IntelliJ / PyCharm / WebStorm / Rider / PhpStorm / RustRover | Gateway supports remote development, but its connection link requires a remote IDE backend path/version as well as the project; not included in this host-and-path-only handoff |
| VSCodium / Kiro / Antigravity / Trae | Remote SSH exists through product-specific or community extensions; their external launch compatibility is not validated here, so they are not enabled |
| Finder / Terminal / iTerm2 / Ghostty / Visual Studio / Android Studio / Xcode / Sublime / Eclipse | No validated equivalent remote-folder editor link in this integration; omitted from the SSH menu |

Local opening prefers an explicit CLI launch before `open -a`: editors such as Wu
link their CLI only into `~/.local/bin` (not PATH), and opening the folder with
`open -a` makes LaunchServices load the app bundle as a data path instead. Wu is
launched through `Wu.app/Contents/MacOS/cli` with `-n <project>`.

On macOS the persisted `terminal` choice represents the system default terminal,
not a fixed Apple Terminal app. Native discovery asks NSWorkspace for the handler
of `/bin/zsh` without launching it, supplies its display name and icon, and
rechecks on installed-app requests even while the editor catalog is cached.
Project/file opening resolves the handler again; files open their parent folder.
An unavailable handler/probe falls back to Apple Terminal. Installed terminals
are never ranked heuristically. Windows keeps its existing terminal launch chain;
SSH, web, VS Code and mobile capabilities are unchanged. This requires an updated
desktop installer as well as the shared UI, not UI OTA alone.

SSH config aliases are preserved so editor-side OpenSSH can apply identity files,
jump hosts and other config. Explicit `-l` and `-p` (including `user@host:port`)
are carried into the link; VS Code-family explicit ports use the Remote-SSH
hex-encoded `{ hostName, user?, port }` authority. Other command-line SSH flags
are rejected with a translated instruction to put them in SSH config and connect
via the alias, rather than silently dropping them. Editor authentication is
independent; Yuri passwords are never transferred.

References: [VS Code URLs](https://code.visualstudio.com/docs/configure/command-line#_opening-vs-code-with-urls),
[Cursor handler confirmation](https://forum.cursor.com/t/cursor-url-handling-issue-with-remote-ssh/73480),
[Windsurf SSH](https://docs.windsurf.com/windsurf/advanced),
[VS Code/Cursor/Windsurf link integration](https://vibekanban.com/docs/settings/general),
[Zed remote development](https://zed.dev/docs/remote-development),
[JetBrains Gateway](https://www.jetbrains.com/help/idea/remote-development-a.html),
[Kiro remote extension policy](https://kiro.dev/docs/privacy-and-security),
[Trae SSH](https://docs.trae.ai/ide/ssh-remote).

## OpenCode CLI (detect, then install)

Managed Desktop / `yuri serve` / HMR discovery still does **not** prefer a packaged extraResource binary. Discovery order: settings/env → PATH `opencode` / known install locations → newest installed stable 2.x under `~/.config/yuri/opencode-cli/<version>/opencode`. Automatic discovery uses only the official `opencode` name and accepts 2.x by version. If nothing usable is found, startup resolves the latest stable 2.x and downloads its `@opencode/cli-<os>-<arch>` package into that data dir; failed registry lookup uses the tested pin. Owned-cache installation/reuse configures new-terminal PATH through the web-owned `terminal-path.js` module; it preserves user shell content, honors zsh `ZDOTDIR`, and handles bash/POSIX/fish or Windows user PATH. A PATH-setup failure logs a warning without discarding a usable runtime and is retried on startup. Only when CLI installation fails (or `YURI_OPENCODE2_AUTO_INSTALL=0` blocks it) does startup fall back to a staged 2.x binary named `opencode` (`opencode.exe` on Windows) under `YURI_BUNDLED_OPENCODE_CLI_DIR` or `process.resourcesPath/opencode-cli`. A healthy v2 `opencode serve` already listening on 4096 is reused; otherwise Yuri starts generic `serve` on 4096 when free. Explicit `OPENCODE_BINARY` / `settings.opencodeBinary` still win for an acceptable 2.x. SSH installation uses `@opencode/cli` and probes `opencode --version`.

SSH reuses any working OpenCode 2.x, independently of the desktop packaging pin. Missing or incompatible CLIs are installed with `@opencode/cli@2`, resolving the registry's latest stable 2.x (never 1.x or 3.x). Bun installs use `--trust` so the required postinstall prepares the executable, including when repairing an existing blocked install. A successful package-manager exit is still verified through `opencode --version` on the managed PATH; a broken Bun binary can otherwise shadow a healthy npm install.

Managed SSH commands run non-login `/bin/sh -c` with `ENV`/`BASH_ENV` cleared, never an interactive login shell. A command-start marker discards preceding shell banners and distinguishes startup-file interception from a missing CLI. Transport/startup failures propagate instead of being treated as an absent installation. This cannot prevent the SSH server's outer user shell from reading its own startup files; interception there is reported as `shellStartup`.

On every successful managed bootstrap, the verified absolute Node and CLI paths are recorded in `~/.config/yuri/ssh-runtime.sh`. Later commands reuse those paths instead of reselecting Node after a PATH/profile change. Missing or unsupported pinned Node falls back to discovery. For existing installations, Node selection first prefers a runtime that can actually open Yuri's `better-sqlite3` binding, then even majors, sibling npm and version. Discovery includes version managers, DevCloud and Homebrew, with POSIX version comparison on Linux/macOS. The selected Node directory is forced first for install, native repair and server startup; invalid inherited Python paths are discarded before native rebuild.

Pinned CLI invocations use their absolute executables, not just PATH ordering.
The selected OpenCode path is also exported as `OPENCODE_BINARY` for the managed
server's child runtime. If the visible/pinned OpenCode is broken or no longer 2.x,
discovery checks other absolute candidates before installing and records a verified
replacement in `ssh-opencode-path` beside the runtime snapshot. Thus a stale Bun
or npm command cannot permanently hide a working 2.x installation. Yuri package
installation must expose the exact requested version before bootstrap proceeds.

The selected directories are also written to `~/.config/yuri/ssh-path.sh` (`ssh-path.fish` for fish). Bootstrap appends an idempotent source line to zsh's `.zprofile`/`.zshrc` (honoring inherited absolute `ZDOTDIR`), bash's `.bashrc` and active login profile, POSIX shells' `.profile`, or fish's `config.fish`. Existing user content is preserved. This terminal setup is best-effort: unsupported shells, read-only startup files, early returns or `exec zsh` do not invalidate verified managed executables. Bootstrap checks OpenCode through its absolute path, never by starting the user's interactive shell. Already-open terminals need a new shell to load the additive PATH setup.

First-time managed Yuri installation attempts one automatic local-to-remote configuration sync after the authenticated SSH forward exists and before `ready`. It reuses the normal allowlist/filtering, generational backups and run records: installed local Magpie selects its native transfer when available; otherwise OpenCode provider credentials use the credential API. An installed but unconfigured Magpie does not fall back to OpenCode credentials. The source is never the currently viewed remote runtime. The internal `desktopSshInitialConfigSyncPending` ID list is written before installation, cleared only after successful sync, and retained across failed installation/sync and desktop restart for retry. Automatic sync is optional: any sync failure is recorded as a warning in SSH logs and the ready status detail, without tearing down the tunnel, blocking navigation or setting `requiresUserAction`. The installed runtime and already completed sync stages remain available; reconnect retries pending sync through the same idempotent engine, and manual sync still reports its own errors normally. Magpie partial warnings remain in SSH logs. Session setup reuses the first-install receipt to avoid transferring twice, and clears a pending marker after a successful explicit retry. Existing installations/upgrades and external servers do not automatically overwrite remote configuration. Deleting an SSH record removes its pending marker. This behavior is installer-owned.

SSH authentication, supported/usable runtimes and required CLIs, verified daemon
shutdown before replacement, service health, the main forward and client-token
authentication remain mandatory. Optional configuration transfer, terminal startup
file setup and extra/LAN forwards must not invalidate an otherwise usable main
connection. Optional failures remain warnings/retryable work, never empty success.

`prepare:opencode-cli` stages `resources/opencode-cli` for packaging/CI; runtime discovery (`resolveOpencodeCliPath`) still ignores that copy — it is only a last-resort after install failure.

## Releases and automatic updates

Packaged desktop apps call `POST /v1/mobile/update/check` with `platform: desktop` on the public update service. Desktop and mobile share `ota/channels/{beta,stable}.json`, major isolation, rollout, pause and beta→stable rollback decisions. The About beta switch overrides the shell's baked channel (prerelease shell → beta, stable shell → stable). Updates are independent of the connected Host. Checks run at startup and hourly while visible, and from the menu/sidebar/Settings.

Download stages the desktop ZIP from `activeBundle.desktop`, checks size/SHA-256 and archive paths, and queues it for the next launch. Restart awaits the existing backend shutdown and uses `app.relaunch()` / `app.exit(0)`. The UI explicitly confirms readiness through local-only `desktop_ota_ready`. A failed/unconfirmed launch returns to the previous good bundle or builtin on the next launch; a 60-second UI readiness timeout requests that recovery restart. Rejected bundle IDs cannot loop. Changing channels invalidates queued downloads. A new native installer version resets cached activation to its builtin assets.

CI builds desktop and mobile ZIPs from the same Web build (the mobile ZIP may still use Capgo encryption). `scripts/desktop-ota-assets.mjs` fingerprints shell/backend sources and locked dependencies. Assembly carries the desktop minimum shell version forward when the fingerprint matches and raises it on change; OTA-only publishing rejects changed shell/backend fingerprints. The desktop floor always compares the installed shell version, never the downloaded UI version. Release CI publishes shared OTA only after installers are published and no longer publishes `latest*.yml`. Existing pre-OTA desktops need a one-time installer upgrade to adopt this mechanism.

The `Release` GitHub Actions workflow runs for `v*` tags or by manual dispatch. Before starting a release:

1. Run `bun run version:bump -- <version>` and update the matching `CHANGELOG.md` section.
2. Set `CSC_LINK`, `CSC_KEY_PASSWORD`, `APP_STORE_CONNECT_PRIVATE_KEY_BASE64`, `APP_STORE_CONNECT_KEY_ID`, and `APP_STORE_CONNECT_ISSUER_ID` for signed and notarized macOS desktop builds. CI imports the Developer ID p12 into a temp keychain and leaves `CSC_LINK` unset for electron-builder, so macos-26 does not hit `SecKeychainUnlock` with the p12 password.
3. Configure `NPM_TOKEN` so the release workflow can publish `@yuriai/web` and `@yuriai/relay-server` to npm. iOS signing secrets are required for the TestFlight upload that runs with the formal release workflow.
4. For a desktop-only release, manually dispatch the workflow with scope `desktop` (the default). Pushing tag `v<version>` retains the full-release behavior.

The workflow creates the GitHub Release and uploads desktop installers. macOS, Windows and Linux use in-app resource OTA plus restart; incompatible shells follow the native installer target. Formal releases also upload Android artifacts and send iOS builds to TestFlight. A dry run keeps the Release as a draft. The version validation step fails early if the requested version differs from the root or Electron package version.

Managed local Desktop startup prefers OpenCode binaries in this order:

1. Explicit overrides: `settings.opencodeBinary`, `OPENCODE_BINARY`, `OPENCODE_PATH`, `YURI_OPENCODE_PATH`, or `YURI_OPENCODE_BIN`.
2. The bundled Desktop CLI in `process.resourcesPath/opencode-cli`.
3. System installs discovered from PATH and known npm/Bun/Scoop/Chocolatey locations.

Use an explicit override when testing a different OpenCode CLI build or when a user needs to point Desktop at a custom binary. The configured path must point to the standalone CLI, not the OpenCode Desktop app executable.

## Common Env Vars

| Variable | Use |
|----------|-----|
| `YURI_UPDATE_ORIGIN` | Verified HTTPS update service origin, supplied at packaging (baked into main) or runtime. No guessed production domain; missing configuration fails update checks explicitly. |
| `YURI_ELECTRON_DEV=1` | Marks the runtime as desktop development mode |
| `YURI_ELECTRON_USE_BUNDLED_UI=1` | Uses staged web assets instead of the HMR dev server |
| `YURI_HMR_UI_PORT` | Preferred Vite UI port for desktop dev, default `5173` |
| `YURI_HMR_API_PORT` | Preferred API port for desktop dev, default `3901` |
| `YURI_RUNTIME=desktop` | Set by Electron before starting the web server |
| `YURI_OPENCODE_CLI_VERSION` / `YURI_OPENCODE2_VERSION` | Optional exact stable 2.x packaging override; otherwise resolves latest stable 2.x. Verification uses the override or staged binary, never a separately fetched release. SSH installs independently resolve latest stable 2.x. |
| `YURI_TARGET_ARCH` | Explicit desktop package architecture (`x64` or `arm64`); Linux requires it to match the native host |
| `YURI_DESKTOP_PROFILE` | Packaging profile: unset/`release` (CI default) or `preview` (local side-by-side QA build; distinct identity, PREVIEW icon, isolated Yuri data dir). Prefer `bun run electron:build:preview` for local Desktop packages. |
| `YURI_DATA_DIR` | Yuri server data root. Dev and Preview derive it from their own Electron `userData` directory. |
| `YURI_DESKTOP_NOTIFY=true` | Enables desktop notification flow in the web server |
| `YURI_SKIP_API_COMPRESSION=true` | Defaulted by Desktop to reduce local CPU overhead |
| `OPENCODE_HOST` / `OPENCODE_PORT` / `OPENCODE_SKIP_START` | Connect Desktop to an external OpenCode server instead of starting one locally |

## Native Features Owned Here

- Floating Mini Chat windows.
- Assistant Mini Chat reuses the same windows, pin controls and lifecycle. Direct
  connections deduplicate by runtime and Assistant ID; returning to main or opening
  contact cards targets a primary window on that runtime, creating it at the exact
  route when absent. Relay is explicitly unsupported. The Assistant IPC and routing
  require an updated installer, not only UI OTA. See the Assistant UI documentation.
- Multiple native windows.
- Native notifications.
- Notification clicks target the originating window, with deduplication scoped to that window. In-process backend notifications target a local-runtime window, excluding relay hosts. Closed windows or windows whose shell runtime changed do not redirect old notifications to another instance.
- One-click open/reveal/open-in-app actions.
- Desktop host switcher and deep-link imports.
- Local and remote instance handling.
- SSH host import, connections, logs, and port forwarding. Managed SSH remotes default to `relayHost: true`: they start with a UI password (configured or a one-time in-memory secret) and `--relay-host` so the remote hosts its own private relay. A leftover `web` serve on the preferred port is restarted as `ssh-remote`. After connect, desktop persists the remote's public relay descriptor next to the local-forward `apiUrl` so this machine can fall back to relay when the SSH tunnel is down; pairing a phone or another desktop still uses the remote's ordinary Add Device flow. Each managed command scopes its own PATH, discovers a Node.js 22+ runtime from common remote locations (preferring even LTS majors 22/24 and a sibling `npm` over odd majors such as 23), installs missing Yuri or OpenCode CLIs with the selected package manager (`@opencode/cli` → `opencode` v2, never 1.x `opencode-ai`), and repairs the Yuri `better-sqlite3` binding when the selected Node ABI requires it (probe first, then clean `node_gyp_bins`, rebuild, retry, and npm reinstall). Bootstrap failures emit a classified `errorCode` plus a short `detail`; the full remote log stays in SSH logs so the desktop client can show user-actionable guidance. Bootstrap also configures and verifies login-shell CLI PATH as described above. Managed SSH remotes can mirror the local `~/.config/opencode` allowlist (config json/jsonc winner + agents/commands/skills/plugins dirs, symlinks dereferenced) and the `~/.agents` agent skills root, with remote-side backups under `.yuri.sync-backup` / `.yuri.sync-backup-agents` and stale counterpart deletion. Selected provider keys use the V2 credential API over authenticated HTTP through the SSH forward, with no credential file or database copying. Preview/apply sync for a given `ssh:<instanceId>` target is process-local exclusive (`sync_in_progress` when already running); each run gets a `syncRunId` and an append-only record under `<YURI_DATA_DIR>/sync-runs/` (newest 20 kept per target, never stored in `settings.json`; records include plan `direction`; readable via `desktop_ssh_sync_runs_list`). Sync planning, selections, POSIX prepare/probe/inventory/finalize scripts, and apply orchestration live in `packages/web/server/lib/config-sync/`. **Push** uses an SSH `TargetExecutor`; **pull** inventories the remote, downloads tar streams over ControlMaster, and applies generational backups locally. Direction changes re-run preview IPC (no cached plan flip). Whitelist selections (`fileGroups` / `singleFiles` / `directories` / `agentsRoot` / `providerCredentials`) are shared by preview and apply. Prepare keeps generational file backups under `<backupRoot>/<syncRunId>/` (retention 5). Provider keys (`providerCredentials`) stay unchecked by default; account merges and in-memory rollback belong to the host config-sync module. Desktop `settings.json` writes from main, ssh-manager, and the in-process web server share one mutation chain via `settings-store.mjs` / `startWebUiServer({ settingsPersistLock })`.
- Auto-update checks, downloads, and restart/apply flow.

## IPC Pattern

### Native GUI plugins

Declarative appearance plugins can supply `yuri.branding` Dock PNGs without a
`main` entry. The existing trusted local native lease advertises
`capabilities.dockIcon`; its narrow `dock-icon` request accepts an inline PNG or
null, never a path or executable code. `plugin-dock-icons.mjs` validates size,
PNG header/dimensions before decoding, and valid pixels before committing.
The newest active window selection owns the app-wide icon; lease release,
navigation, disable and replacement restore the preceding selection or default.
`syncMacDockIcon` leaves an active plugin icon intact on system appearance changes.
Only runtime Dock artwork changes; signed app assets, Finder/Launchpad icons and
update identity are unchanged. Preview builds do not advertise this capability.

`gui-plugin-host.mjs` runs the standard OpenCode `./gui-experimental` bundle's
`main` entry and typed IPC. It reads inventory/code/options itself through the
in-process backend's `getGuiPluginClient()`; renderers supply only plugin id and
expected revision. No renderer-supplied code, endpoint or credential is executed.
The backend additionally requires lifecycle-confirmed managed/shared ownership and
a loopback endpoint; an external server or SSH forward is not trusted merely because
its URL looks local. The controller getter belongs on the returned server handle,
not the feature-route dependency bag.
The pinned SDK module map is shared with UI under `lib/gui-plugins/main-modules.mjs`
and bundled into main, without additional dependencies.

`yuri:gui-plugin` requires the exact local UI main frame and a main-owned local
runtime identity (no remote/Relay instance). The local preload `guiPlugins`
capability carries opaque document leases. Main entries are shared across windows;
the last lease release stops the instance. Navigation, window destruction, revision
replacement and app shutdown revoke calls and run cleanup (up to three seconds).
`ctx.provide`, IPC methods/state/events, cancellation, `ctx.windows`, `onCleanup`,
app metadata and translations are supported. Native storage, serverEndpoints, cli,
embeds and native menu registries still fail explicitly. Plugins own their native
resources and must register cleanup for them. Fetch/evaluation failures retain the
running revision; setup failures clean partial resources and surface an error.

Only known UI document paths qualify for native GUI IPC; same-origin preview/API
documents are rejected. Before window-only GUI code executes in a local UI document,
the renderer awaits `window-only`: main revokes that document's leases and removes
its local-only desktop IPC privileges until a new document commits. GUI panels and
format rendering remain available. Same-document navigation cannot clear this mode.
Runtime changes revoke leases before navigation, and outgoing state/events recheck
the window's current authorization. This is a native capability boundary, not a JS
sandbox or support for mixing remote window code with local native permissions.

GUI IPC uses serializable success/failure envelopes; renderer-side reconstruction
preserves `error.code` through contextBridge. Stable `GUI_PLUGIN_*` codes and consumer
guidance live in `packages/ui/src/lib/gui-plugins/DOCUMENTATION.md`. Host logs record
codes without plugin arguments or upstream payloads. Plugins can catch unsupported
native actions and keep their previews usable.

Native plugin main entries can use Electron APIs, but the independent container
view-export contracts below do not execute plugin main. These capabilities require
an updated installer (main + preload), not only UI OTA.

Focused validation: `bunx vitest run --project @yuriai/electron packages/electron/gui-plugin-host.test.mjs packages/electron/scripts/gui-plugin-evidence.test.mjs`.
The evidence fixture runs the production preload/window host in real macOS Electron
with Vite HMR on loopback and bundled UI on the packaged origin and checks generated PDF bytes. Its service
inventory is mocked; it does not validate a signed installer, Eficy's export UI or
Windows/Linux runtime behavior.

### Container view export (GSAPI v1)

`view-export.mjs` owns two independent client capabilities, `exportPDF` and
`exportLongImage`, behind `__YURI_DESKTOP__.viewExport.request/subscribe` and the
`yuri:view-export` / `yuri:view-export:event` channels. The wire contract is
`packages/ui/src/lib/view-export/types.ts`. Neither method accepts `format`.
Inputs are static `{ snapshot: { html, width, height }, filename, taskId }`, with
optional `pageSize: 'a4' | 'letter'` for PDF. Main independently enforces 16 MiB
UTF-8 HTML, 8192 × 32768 dimension bounds and 16,777,216 output pixels.

Only an owned, allowlisted application main-frame document qualifies. The capability
is intentionally available when that app connects to remote/Relay or enters GUI
window-only mode; remote pages, iframes and same-origin preview/file/API routes are
rejected. Existing GUI native-main and all other IPC gates remain unchanged.
The preload has no generic native execution or destination-path API.

Each export creates an ephemeral isolated session and a sandboxed, preload-free
renderer with JavaScript disabled. CSP, request filtering, denied permissions and
navigation/window guards block external resources. Only fixed host readiness code
runs through CDP. PNG capture includes the entire declared snapshot at one output
pixel per CSS pixel; PDF uses paginated A4 (default) or Letter with 24 pt (1/3 inch)
margins on every side. PDF maps 96 CSS pixels to 72 pt, never enlarges content, and
shrinks only when its width exceeds the printable page width. Progress carries the
task ID and real stage, with no estimated percentages. A native save picker chooses
the destination. Bytes are written to an exclusive sibling staging file and atomically
renamed; `saved` is returned only after that commit. Failures return `EXPORT_*`
envelopes without paths or snapshot content.

One task per owner is allowed. Cancel, owner navigation/destruction, runtime switches
and shutdown tear down rendering and discard late results. Electron's save dialog
has no abort API: if cancellation happens while the picker is open, its eventual
selection is ignored and the owner remains busy until the user closes the picker.
The short atomic rename commit is non-cancellable, so a committed file returns
`saved` rather than a misleading cancellation. Shutdown awaits active task cleanup.

Focused validation:
`bunx vitest run --project @yuriai/electron packages/electron/view-export.test.mjs packages/electron/scripts/view-export-evidence.test.mjs`.
The real Electron fixture exercises the production host/preload under loopback Vite
HMR and packaged `yuri-ui://` origins, verifies multipage A4/Letter PDF and the bottom
pixels of a complete long PNG, blocked snapshot network/script behavior, cancellation
and route denial. It substitutes the native picker destination; it does not prove
OS chooser interaction, signed packaging, or Windows/Linux behavior. Set
`YURI_TEST_EVIDENCE_DIR` to retain generated PDFs/PNG and JSON evidence.

Renderer code should call the desktop bridge exposed by `preload.mjs`. Do not import Electron from shared UI code.

Add new native capabilities in this order:

1. Add or update the `preload.mjs` bridge only if a new renderer-facing shape is needed.
2. Add the real command handling in `main.mjs` under `yuri:invoke`.
3. Gate privileged commands in main process logic so remote pages cannot access local filesystem or shell capabilities.
4. Keep shared UI runtime contracts in `packages/ui` and server/runtime APIs in `packages/web` when the behavior is not inherently native.

## Virtual Image Asset Protocol

The durable `image-disk-cache.mjs` adapter also serves general file MIME types through the shared UI file-resource owner. Existing `image-cache-v1` disk data and image IPC names remain compatible. New preload capability `fileResources` enables generic reads and hit-only `lookup`; the gated lookup registers the same navigation/destroy lease cleanup as acquire. Cached protocol reads implement single byte ranges, suffix/open-ended seek, HEAD and 416. Native storage accepts up to 256 MiB per file; shared UI complete-body acquisition still caps at 32 MiB. The one-use image protocol below remains a display adapter, distinct from this durable store. Generic cached HTML carries a restrictive CSP and does not replace original-origin HTML previews.

Relay/host-backed images need a browser-consumable URL that Chromium can load as `<img src>` / CSS without giving main-process code tunnel credentials or host filesystem paths. Desktop uses a dedicated secure custom scheme and a local-only push bridge:

| Piece | Role |
|-------|------|
| Scheme | `yuri-asset` (privileged: `standard`, `secure`, `supportFetchAPI`, `corsEnabled`, **`stream`**) |
| URL form | `yuri-asset://stream/<assetId>` — opaque id in the path only; no userinfo, query, fragment, or host paths |
| Registry | `virtual-asset-protocol.mjs` maps `assetId` → `protocol.handle` `ReadableStream` |
| Static UI | Unchanged: packaged pages stay on `yuri-ui://` |

### Renderer bridge (local page only)

Exposed only when the page is the packaged UI (`yuri-ui://app`) or the exact local loopback origin. Remote host pages do **not** get `virtualAsset`. Main re-checks `isLocalSender` on every channel.

```ts
// window.__YURI_DESKTOP__.virtualAsset

type VirtualAssetCreateResult = {
  assetId: string;
  url: string;       // yuri-asset://stream/<assetId>
  mimeType: string;  // normalized image/* 
};

virtualAsset.create({ mimeType: string }): Promise<VirtualAssetCreateResult>
virtualAsset.push(assetId: string, chunk: ArrayBuffer | Uint8Array): Promise<{
  ok: true;
  queuedBytes: number;
  totalBytes: number;
}>
virtualAsset.finish(assetId: string): Promise<{ ok: true }>
virtualAsset.cancel(assetId: string): Promise<{ ok: true }>
```

IPC channels (not via `yuri:invoke`):

- `yuri:asset:create` — `{ mimeType }`
- `yuri:asset:push` — `{ assetId, chunk }`
- `yuri:asset:finish` / `yuri:asset:cancel` — `{ assetId }`

### Lifecycle and limits

1. Local UI creates an asset with an image MIME (`image/png`, `image/jpeg`, …).
2. UI pulls bytes from the relay tunnel (or any renderer-owned source) and `push`es bounded chunks.
3. UI or layout assigns `url` to an image element; Chromium requests the scheme; main returns a streaming `Response`.
4. UI calls `finish` when the body is complete, or `cancel` on error/unmount. Protocol abort / stream cancel also destroy the asset.

Default bounds (see `DEFAULT_VIRTUAL_ASSET_LIMITS`): max concurrent assets, max queued bytes (backpressure), max chunk size, max total bytes, and TTL for idle assets. One consumer per `assetId` (second request → 409). `push` never buffers past `maxQueuedBytes`; when the queue is full it waits for the protocol consumer to drain (or for cancel / finish / dispose / TTL). A missing consumer therefore cannot hang the renderer pump forever or grow memory without bound.

Security invariants:

- Main never sees host paths, bearer tokens, or relay keys — only opaque ids + binary chunks + image MIME.
- Remote renderer pages cannot create or feed assets.
- Does not share the `yuri-ui` protocol handler.

## Relay Preview Loopback Gateway

When the desktop UI is connected to a Host over **private Relay**, Chromium cannot load Host loopback preview pages through `relay://` or by hitting the client machine's ports. Preview therefore uses a **local-only** HTTP gateway in the Electron main process:

- Bind **`127.0.0.1` only** on an **ephemeral port**. Unauthenticated front door: **GET/HEAD** and **WebSocket upgrade** under path prefix **`/api/preview/proxy/`** only (everything else 404).
- One owner `webContents` (the local page that called `ensure`). Multi-window: that window only; owner gone or send failure → HTTP 503 / WS close.
- Main is a dumb pipe: no Relay keys, Host URLs, or bearer tokens. HTTP: emits `{ requestId, method, path }` to the owner; renderer `runtimeFetch`es and streams body back (`begin` / `push` / `end` / `abort`). WS: emits `ws-open` / `ws-message` / `ws-close`; renderer mints `yuri_url_token`, opens via `openRuntimeWebSocket`, and pipes frames (`wsOpened` / `wsSend` / `wsClose`).
- Auth stays on existing **`yuri_preview_token` + `yuri_url_token`** query rewrite. Chromium cannot apply tunneled **`Set-Cookie`** into the iframe jar, so the gateway never re-emits Set-Cookie — **upstream-app cookies (login on the previewed site) are dropped over Relay**. Never log gateway URLs, tokens, or paths with query.
- LAN/direct Preview does **not** start the gateway; iframe `src` stays `authenticatedAsset(...)`. IPC channels are separate (`yuri:preview-gateway:*`), local-page only, and are **not** on `COMMANDS_SAFE_FOR_REMOTE`.

```ts
// window.__YURI_DESKTOP__.previewGateway (local page only)
previewGateway.ensure(): Promise<{ origin: string }>  // http://127.0.0.1:<port>
previewGateway.begin({ requestId, status, headers })
previewGateway.push(requestId, chunk)  // await each chunk (backpressure)
previewGateway.end(requestId) / previewGateway.abort(requestId)
previewGateway.wsOpened({ requestId }) / wsSend(requestId, data, binary?) / wsClose(requestId, { code?, reason? })
```

## Logs And Data

### Yuri installer migration (2.x window)

`brand-migration.mjs` is the single desktop startup coordinator. The new release,
Preview and development roots are respectively `Yuri`, `Yuri Preview` and `Yuri Dev`
under Electron's platform `appData`. Each reads only the corresponding previous
`OpenChamber` / `OpenChamberY` profile. Multiple legacy candidates require the user
to select one source outside the application; they are never merged silently.

Before storage owners start, migration checks that the previous desktop process is
closed, snapshots only `Local Storage` and `IndexedDB` into
`userData/migration-source-v1`, and takes consistent SQLite `VACUUM INTO` snapshots
of the desktop session-index, message-queue and transcript-cache databases (WAL
included). Existing destination files win. The image cache is staged and renamed.
Symlinks, corruption and unreadable sources fail closed. Original files remain
untouched. Host-owned state is handled by the web package's migration owner.

After Electron readiness but before any application window/preload runs, two hidden,
sandboxed, preload-free windows open the snapshot's `openchamber-ui://app` origin
and the new `yuri-ui://app` origin. A temporary protocol handler serves only an empty
page, denies all other URLs and is removed after import. The legacy origin is never
accepted by the privileged IPC gates. Database/store/index schemas, keys and values
are transferred record-by-record; Blob/File attachments, binary data and dates retain
their types. Only storage key/database identifiers are renamed; user content is not.
Independent destination databases win as a whole, including higher versions and
deleted records. Only databases created with the atomic desktop migration ownership
store may resume; per-database completion receipts prevent resurrection after later
deletion. localStorage uses per-key tombstones and changes namespace segments only,
preserving encoded URLs and opaque scope bytes. Limits are 64 databases,
200,000 records, 1 GiB encoded total, 64 MiB binary per record and 16 MiB localStorage.
Cookies, sessionStorage, service workers, Chromium preferences and old OTA bundles
are not imported. Loopback/HMR origins are not automatically re-originated.

Each IndexedDB write is transactional. The completion receipt
`yuri-desktop-migration-v1.json` is atomically renamed only after successful import
and storage flush. Failure shows an import error and exits before loading an empty
application; the snapshot and original remain recoverable. Retry resumes by inserting
missing records without overwriting current state. The snapshot is deliberately
stable across retries: do not resume editing in the old application mid-import.
An invalid receipt, unsupported schema/value type or exceeded bound is a visible
failure requiring recovery, not a successful empty migration. Source/snapshot cleanup
is manual after verified recovery; the installer never deletes the only old copy.

OTA requests and `desktop-ota.json` use `applicationId: dev.yuri.desktop` and
`shellApiVersion: 2`. The manifest assembler and update service must share these
fields. A foreign or pre-Yuri resource bundle is rejected before activation. Existing
Preview builds do not initialize the release updater and require manual Preview
installer updates; their bridge reports the `.preview` identity. Development reports
`.dev`. Neither can download a release-identity installer through the update bridge.
backend OTA no-automatic-rollback behavior is retained. Native IDs
`dev.yuri.desktop`, `.preview` and `.dev`, the `@yuriai` scope and `yee94/yuri` repository
are candidates pending external ownership/signing verification.

Legacy scan exceptions are confined to the explicit source identities/protocol/name
mapping/process guard in `brand-migration.mjs`, old-input fixtures in
`brand-migration.test.mjs` and `scripts/brand-migration-evidence.mjs`, and this migration
documentation. Owner: desktop maintainers. Exit: after the 2.x migration window and
successful user recovery, remove the importer and its legacy fixtures together; never
remove compatibility strings independently while the importer remains supported.

`test:brand-migration` retains a temporarily skipped real Electron old-profile seed,
new-origin import and independent restart verification for drafts, attachment bytes,
transcript content, schema and settings. Unit tests cover WAL, destination precedence, corruption/retry,
running-source refusal and Preview isolation. macOS headless Electron evidence does
not verify Windows/Linux installation, signed upgrades, OS credentials, Dock cache,
real user-profile imports or remote update deployment.

Electron uses `electron-log`. In development, console logs are also visible in the terminal. Packaged apps route `console.warn` and `console.error`, plus explicit `electron-log` events, through the platform log path for the `Yuri` app name; ordinary `console.debug`, `console.info`, and `console.log` calls are no-ops.

Development builds use a separate user data directory named `Yuri Dev`, so dev state does not overwrite normal packaged app state.

## Things To Be Careful With

- Keep desktop-specific code in this package. Do not move OpenCode feature backend logic into Electron.
- Use hidden Windows process launches for background helpers. Avoid visible console flashes.
- Keep `@yuriai/web`, `bun-pty`, `node-pty`, and native modules external in `bundle-main.mjs`; bundling them can break Electron startup.
- Rebuild native modules after dependency or Electron version changes.
- Test both HMR dev mode and bundled UI mode when changing startup, preload, routing, or packaged asset behavior.

## Quick Checks

```bash
bun run type-check:electron
bun run lint:electron
bun run electron:dev:bundled
```

For full repo validation before shipping:

```bash
bun run type-check
bun run lint
```
