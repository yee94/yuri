# <picture><source media="(prefers-color-scheme: dark)" srcset="https://github.com/yee94/yuri/raw/HEAD/docs/references/badges/yuri-logo-dark.svg"><img src="https://github.com/yee94/yuri/raw/HEAD/docs/references/badges/yuri-logo-light.svg" width="32" height="32" align="absmiddle" /></picture> @yuriai/web

The Host provides selective history import from Claude Code, Codex,
Cursor and DeepSeek Harness in the setup tour. OpenCode's current-instance
history can also register its original projects without copying sessions.
Sample entries asynchronously show verified “Already imported” badges.
External histories become new OpenCode
sessions through the official import API; original data is not modified. The tour
and background source jobs import conversations only, never rules, skills or settings.
The tour detects installed tools and shows five read-only examples per source.
“Next” starts Host-owned scanning, validation and import in the background,
creating/registering missing projects and verifying saved sessions. Existing
existing settings files are untouched. Partially completed imports count as finished
and leave the background list; their failure receipts remain available.
See `server/lib/history-import/DOCUMENTATION.md` for supported
formats, conflict/retry policy and conversion limits.

[![GitHub stars](https://img.shields.io/github/stars/yee94/yuri?style=flat&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzMiIgaGVpZ2h0PSIzMiIgZmlsbD0iI2YxZWNlYyIgdmlld0JveD0iMCAwIDI1NiAyNTYiPjxwYXRoIGQ9Ik0yMjkuMDYsMTA4Ljc5bC00OC43LDQyLDE0Ljg4LDYyLjc5YTguNCw4LjQsMCwwLDEtMTIuNTIsOS4xN0wxMjgsMTg5LjA5LDczLjI4LDIyMi43NGE4LjQsOC40LDAsMCwxLTEyLjUyLTkuMTdsMTQuODgtNjIuNzktNDguNy00MkE4LjQ2LDguNDYsMCwwLDEsMzEuNzMsOTRMOTUuNjQsODguOGwyNC42Mi01OS42YTguMzYsOC4zNiwwLDAsMSwxNS40OCwwbDI0LjYyLDU5LjZMMjI0LjI3LDk0QTguNDYsOC40NiwwLDAsMSwyMjkuMDYsMTA4Ljc5WiIgb3BhY2l0eT0iMC4yIj48L3BhdGg%2BPHBhdGggZD0iTTIzOS4xOCw5Ny4yNkExNi4zOCwxNi4zOCwwLDAsMCwyMjQuOTIsODZsLTU5LTQuNzZMMTQzLjE0LDI2LjE1YTE2LjM2LDE2LjM2LDAsMCwwLTMwLjI3LDBMOTAuMTEsODEuMjMsMzEuMDgsODZhMTYuNDYsMTYuNDYsMCwwLDAtOS4zNywyOC44Nmw0NSwzOC44M0w1MywyMTEuNzVhMTYuMzgsMTYuMzgsMCwwLDAsMjQuNSwxNy44MkwxMjgsMTk4LjQ5bDUwLjUzLDMxLjA4QTE2LjQsMTYuNCwwLDAsMCwyMDMsMjExLjc1bC0xMy43Ni01OC4wNyw0NS0zOC44M0ExNi40MywxNi40MywwLDAsMCwyMzkuMTgsOTcuMjZabS0xNS4zNCw1LjQ3LTQ4LjcsNDJhOCw4LDAsMCwwLTIuNTYsNy45MWwxNC44OCw2Mi44YS4zNy4zNywwLDAsMS0uMTcuNDhjLS4xOC4xNC0uMjMuMTEtLjM4LDBsLTU0LjcyLTMzLjY1YTgsOCwwLDAsMC04LjM4LDBMNjkuMDksMjE1Ljk0Yy0uMTUuMDktLjE5LjEyLS4zOCwwYS4zNy4zNywwLDAsMS0uMTctLjQ4bDE0Ljg4LTYyLjhhOCw4LDAsMCwwLTIuNTYtNy45MWwtNDguNy00MmMtLjEyLS4xLS4yMy0uMTktLjEzLS41cy4xOC0uMjcuMzMtLjI5bDYzLjkyLTUuMTZBOCw4LDAsMCwwLDEwMyw5MS44NmwyNC42Mi01OS42MWMuMDgtLjE3LjExLS4yNS4zNS0uMjVzLjI3LjA4LjM1LjI1TDE1Myw5MS44NmE4LDgsMCwwLDAsNi43NSw0LjkybDYzLjkyLDUuMTZjLjE1LDAsLjI0LDAsLjMzLjI5UzIyNCwxMDIuNjMsMjIzLjg0LDEwMi43M1oiPjwvcGF0aD48L3N2Zz4%3D&logoColor=FFFCF0&labelColor=100F0F&color=66800B)](https://github.com/yee94/yuri/stargazers)
[![GitHub release](https://img.shields.io/github/v/release/yee94/yuri?style=flat&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzMiIgaGVpZ2h0PSIzMiIgZmlsbD0iI2YxZWNlYyIgdmlld0JveD0iMCAwIDI1NiAyNTYiPjxwYXRoIGQ9Ik0xMjgsMTI5LjA5VjIzMmE4LDgsMCwwLDEtMy44NC0xbC04OC00OC4xOGE4LDgsMCwwLDEtNC4xNi03VjgwLjE4YTgsOCwwLDAsMSwuNy0zLjI1WiIgb3BhY2l0eT0iMC4yIj48L3BhdGg%2BPHBhdGggZD0iTTIyMy42OCw2Ni4xNSwxMzUuNjgsMThhMTUuODgsMTUuODgsMCwwLDAtMTUuMzYsMGwtODgsNDguMTdhMTYsMTYsMCwwLDAtOC4zMiwxNHY5NS42NGExNiwxNiwwLDAsMCw4LjMyLDE0bDg4LDQ4LjE3YTE1Ljg4LDE1Ljg4LDAsMCwwLDE1LjM2LDBsODgtNDguMTdhMTYsMTYsMCwwLDAsOC4zMi0xNFY4MC4xOEExNiwxNiwwLDAsMCwyMjMuNjgsNjYuMTVaTTEyOCwzMmw4MC4zNCw0NC0yOS43NywxNi4zLTgwLjM1LTQ0Wk0xMjgsMTIwLDQ3LjY2LDc2bDMzLjktMTguNTYsODAuMzQsNDRaTTQwLDkwbDgwLDQzLjc4djg1Ljc5TDQwLDE3NS44MlptMTc2LDg1Ljc4aDBsLTgwLDQzLjc5VjEzMy44MmwzMi0xNy41MVYxNTJhOCw4LDAsMCwwLDE2LDBWMTA3LjU1TDIxNiw5MHY4NS43N1oiPjwvcGF0aD48L3N2Zz4%3D&logoColor=FFFCF0&labelColor=100F0F&color=205EA6)](https://github.com/yee94/yuri/releases/latest)

Run [OpenCode](https://opencode.ai) in your browser. Install the `opencode` v2 CLI, open `localhost:3000`, done. Works on desktop browsers, tablets, and phones as a PWA.

Full project overview, screenshots, and all features: [github.com/yee94/yuri](https://github.com/yee94/yuri)

## Repository HMR development

The browser graph filter retains the existing import-free notification admission
wire validator at `server/lib/notifications/admission-event.js`, which both clients
already consume. Other server implementation files remain excluded; this narrow
exception does not expose notification delivery, credentials or server transports.

The web Files API (also used by Electron and hosted/native mobile) searches
through the shared V2 client's `file.find` (`/api/fs/find`). A typed
`LocationNotFoundError` skips a deleted project/worktree without a UI error;
authentication, transport, and other failures still reject. Readiness uses
`/api/info` only, never a legacy health fallback.

Assistant and Summary AI inference uses the external OpenCode service through a
built-in RPC plugin staged in an isolated temporary Location, never by editing
global OpenCode config. `bun run build:llm-bridge` uses tsdown to prebundle only the
inference SDK and host service tags; OpenCode core/AI stay build-only dependencies.
The output is a self-contained plugin;
web build/prepack/development API scripts run it. See
`server/lib/llm/DOCUMENTATION.md` for supported authentication/protocol adapters and
the shared-filesystem requirement for external services.

The in-process server controller exposes `getGuiPluginClient()` only to its desktop
owner. It resolves the current authenticated OpenCode client for native GUI plugin
inventory and bundle reads; this client is never an HTTP or renderer IPC response.

From the repository root, run `bun run dev:web:hmr` (or start it in tmux with
`tmux new-session -s vite 'bun run dev:web:hmr'`). Open `http://127.0.0.1:5180`;
the API listens on port 3902. The supervisor restarts a crashed Vite or API
independently, with a 1–10 second backoff for repeated failures. On macOS it
cleans up the failed process group before restarting, including descendants
whose launcher has already exited. Ctrl-C stops both groups and cancels retries.
Logs remain in the tmux pane. Restarting preserves Vite's dependency cache;
`YURI_VITE_FORCE=1` remains an explicit cache-reset option.

The `/api` development proxy preserves the browser-facing `Host`; rewriting it
to the API port would falsely reject same-origin cookie-authenticated mutations
(including background-task resume/removal). External origins remain rejected.

Development servers (`dev:server`, `dev:server:watch`, including HMR/full/mobile
live reload) run with `NODE_ENV=development`. WeChat channels are disabled by
default in development and Electron dev: no channel database access, lease,
polling, sending, QR login, disconnect or rebind. Existing production bindings
are not removed. `YURI_WEIXIN_ENABLED=1` explicitly opts in for channel testing;
use a separate Yuri data directory and test WeChat account. `YURI_WEIXIN_ENABLED=0`
disables the channel in any environment. Merely isolating data does not bypass
WeChat's single-entry binding restriction.

Scheduled-task execution is also disabled in development and Electron dev,
including manual runs, history/result recovery and task-state synchronization.
The development Host does not open the scheduled-task run-history database or
hand production results to Bots. Saved production tasks and Bot bindings are
left unchanged; no production message is redirected into development.

Enterprise Bot channels (WeCom AI Bot, Feishu and DingTalk Stream) likewise default
to disabled in development. `YURI_CHANNELS_ENABLED=1` enables their shared runtime
for isolated test Bots; `0` disables it in any environment. Each saved Bot's message
channel dialog owns configuration; secrets stay on the selected Host. These are
outbound platform long connections, not public webhooks or MCP Streamable HTTP.
Chat SDK adapters normalize messages without replacing Yuri's durable authorization,
receipt and contact execution ownership. See `server/lib/assistants/channels/`.

HMR skips React Compiler by default; use `YURI_HMR_REACT_COMPILER=1 bun run dev:web:hmr`
when checking compiler-specific behavior. Production builds always retain the
compiler, regardless of that development toggle. Package-based vendor chunk
groups apply only to production builds: applying them to experimental bundled
development merges lazy language stubs and eagerly triggers their compilation.
Normal HMR uses per-module ESM. Experimental bundled development is opt-in via
`YURI_HMR_BUNDLED_DEV=1`; its lazy-compilation queue can stall navigation while
other tabs reconnect or compile entries. Neither development toggle changes
production compilation or the OpenCode connection mode.

By default the HMR API attaches to the same shared OpenCode service as the
desktop app, so heavy dev traffic can slow the desktop too.
`YURI_HMR_ISOLATED_OPENCODE=1` starts a private OpenCode instead (port
`YURI_HMR_OPENCODE_PORT`, default 4196) with its own database, sessions and
worktrees under `data/hmr/opencode/`. Global OpenCode config stays shared, and the
shared `auth.json` seeds credentials on first start only. The isolated instance
does not see desktop sessions, and it costs a second OpenCode process.
It also isolates Yuri settings, assistants and scheduled-task state under
`data/hmr/yuri/` (or `YURI_HMR_DATA_DIR/yuri/`). Configure development projects
there separately; existing desktop state is neither copied nor modified.
Hosts connected to different OpenCode databases must not share assistant watches.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/yee94/yuri/main/scripts/install.sh | bash
```

On Linux x64/arm64 with glibc 2.36+, this installs a self-contained release:
private Node 24, precompiled native modules, browser assets and native OpenCode.
No system Node, npm, Python or compiler is needed. The installer requires bash,
curl or wget, tar and a SHA-256 utility; it does not edit shell profiles or system
Node. Alpine/musl is not supported by this distribution.

For a specific release (including beta), download its Linux CLI archive and
checksum from GitHub Releases, or run the installer with `--version <version>`.
Extracted archives run through `./yuri`; installer-managed releases use
`~/.local/bin/yuri` and retain old versions under `~/.local/share/yuri/versions`.

Alternatively install the npm distribution manually:
`bun add -g @yuriai/web` (or npm, pnpm, yarn).
That distribution still requires Node.js 22+ and a compatible OpenCode v2 CLI
(PATH or `OPENCODE_BINARY`; missing OpenCode is downloaded automatically).
`yuri update` on the self-contained distribution still refuses npm-based updates.
An installer-managed Host can update itself over HTTP (Host self-update, which
downloads the matching release archive); manually extracted archives must stop
the Host and use the bundled `install.sh --version <version>`, or let an updated
desktop align an SSH-managed Host on reconnect.
See `scripts/portable/DOCUMENTATION.md` for build and verification boundaries.

## Usage

By default, Yuri connects to the official shared OpenCode background service used by Desktop and TUI. Closing Yuri leaves OpenCode running, and the next launch reuses it. If the service cannot start, Yuri reports the failure for retry instead of launching a private fallback. On macOS/Linux, automatic CLI discovery follows the user's interactive login-shell PATH; explicit settings/environment overrides take precedence. In-app upgrades of a shared global installation run that selected CLI's `upgrade` command, verify its on-disk version, then restart the shared service through the same CLI entry path. Homebrew symlinks remain entry paths rather than being pinned to a Cellar version. Owned-cache installations continue to use the cache installer. Failed global upgrades never silently switch to a private cache.

Explicit `OPENCODE_HOST` / `OPENCODE_PORT` connections keep their existing behavior. `YURI_OPENCODE_SHARED_SERVICE=0` selects the private managed lifecycle when required by an existing deployment.

When no usable OpenCode is installed, Yuri resolves the latest stable 2.x release, downloads the native CLI into its data directory, and configures the user's shell PATH. Failed release discovery is reported instead of installing an old fallback. Open a new terminal to use `opencode`. Existing global CLIs are reused; owned cached versions remain usable offline. Shell setup failures are logged separately and retried at the next startup.

```bash
yuri                          # Start on port 3000
yuri --port 8080              # Custom port
yuri --lan --port 3000        # Listen on LAN (0.0.0.0)
yuri --ui-password secret     # Password-protect UI
yuri startup enable           # Start at login as a native service
YURI_UI_PASSWORD=secret yuri startup enable # Save service password env
yuri startup status           # Show startup service status
yuri startup disable          # Remove startup service
yuri connect-url --port 3000  # Add this server to Yuri Desktop
yuri connect-url --server http://host:3000 --qr
yuri connect-url --port 3000 --qr
yuri logs                     # Follow latest instance logs
OPENCODE_PORT=4096 OPENCODE_SKIP_START=true yuri                    # Connect to external opencode v2 server
OPENCODE_HOST=https://myhost:4096 OPENCODE_SKIP_START=true yuri  # Connect via custom host/HTTPS
yuri stop                     # Stop server
yuri update                   # Update to latest version
```

`startup enable` snapshots your current environment into the native service so startup behaves like you launched `yuri` from the same shell. This preserves provider tokens, PATH, SSH agent settings, and other CLI auth/config env vars. Use `--no-env-snapshot` for a minimal service env.

## Self-hosted Private Relay

Run a private Relay when Yuri Hosts need outbound-only remote access:

Install and run Yuri Hosts with `@yuriai/web`. Install the self-hosted Relay server separately:

```sh
npm install -g @yuriai/relay-server
yuri-relay --public-url wss://relay.example.com/ws
```

Use TLS at a reverse proxy and keep the default loopback listener. From the repository root, Docker deployment uses:

```sh
YURI_RELAY_SERVER_PUBLIC_URL=wss://relay.example.com/ws \
YURI_RELAY_PUBLISHED_PORT=8787 \
docker compose --project-directory . -f deploy/relay/docker-compose.relay.yml up -d --build
```

Compose publishes `127.0.0.1:${YURI_RELAY_PUBLISHED_PORT:-8787}` by default. `YURI_RELAY_PUBLISHED_PORT` selects the host port, and a TLS reverse proxy provides the public `wss://` entry point.

Point every Yuri Host at the Relay, then generate a Relay pairing link or enable Relay pairing:

```sh
YURI_RELAY_URL=wss://relay.example.com/ws yuri
```

The **Add a device** dialog and Host default to `wss://relay.useyuri.top/ws`. The Host persists the selected endpoint before creating the QR code; `YURI_RELAY_URL` remains authoritative when set. The creating client remembers the last effective endpoint locally. Saved endpoints and existing pairings are not rewritten. The default Workers Relay does not provide APNs Push; configure `YURI_PUSH_RELAY_URL` separately when needed.

Saved pairing candidates retain their endpoint snapshot, including the Relay URL. Mobile and Desktop clients reconnect through that saved endpoint until a new pairing flow replaces it. See [Yuri Relay Server](https://github.com/yee94/yuri/tree/main/packages/relay-server#readme) for bundle builds, reverse-proxy configuration, security, operations, and systemd guidance.

### Connect other Yuri apps

Use `connect-url` when a web/API server should be added to Yuri Desktop or another Yuri app. If no server is running on the selected port, Yuri starts one first.

```bash
yuri connect-url --port 3000
yuri connect-url --port 3000 --qr
yuri connect-url --port 3000 --json
yuri connect-url --port 3000 --name "Workstation"
yuri connect-url --port 3000 --lan --server http://workstation.local:3000 --qr
```

### Headless/API-only server for Desktop

Use this on a remote machine when you want Yuri running as a web/API server, then connect to it from Yuri Desktop on another machine:

```bash
yuri connect-url --port 3000 --api-only --lan --server http://workstation.local:3000 --qr --ui-password your-password
```

`--api-only` starts API routes without serving browser UI assets. `--lan` binds the server so other machines can reach it. `--server` is the address saved into the Desktop connection link. `--ui-password` protects browser access if UI routes are enabled elsewhere; the generated client token is what Desktop uses for API access.

This creates a remote client token and prints an `yuri://connect?...` link. The link contains the server URL, token, label, and payload version. In Yuri Desktop, paste it in **Settings -> Remote Instances -> Direct Instances -> Import Link** to add that server as an Instance.

If the server was started with `--lan` or `--host 0.0.0.0`, `connect-url` automatically advertises a detected LAN IP instead of `127.0.0.1`. Use `--server <url>` when you want to advertise a specific DNS name, Tailscale address, reverse proxy URL, or HTTPS endpoint.

If you are exposing the server beyond localhost, start it with a password:

```bash
yuri serve --lan --port 3000 --ui-password your-password
```

Generating a client token does not automatically password-protect the hosted browser UI. `--ui-password` protects browser access; the client token lets another Yuri app connect to this server.

<details>
<summary>Connect to external OpenCode server</summary>

The external host must be **OpenCode v2**. Yuri runs v2 health (`GET /api/info`) and V1 migration (`GET /api/experimental/migration/v1`) checks; a 1.x server will not pass. Automatic discovery uses the official `opencode` command only. `OPENCODE_BINARY` and `settings.opencodeBinary` can override the executable path; admission is checked by version.

```bash
OPENCODE_PORT=4096 OPENCODE_SKIP_START=true yuri
OPENCODE_HOST=https://myhost:4096 OPENCODE_SKIP_START=true yuri
```

| Variable | Description |
|----------|-------------|
| `OPENCODE_HOST` | Full base URL of external OpenCode v2 server (overrides `OPENCODE_PORT`) |
| `OPENCODE_PORT` | Port of external OpenCode v2 server |
| `OPENCODE_SKIP_START` | Skip starting embedded OpenCode server |
| `YURI_OPENCODE_HOSTNAME` | Bind hostname for managed OpenCode server (default: `127.0.0.1`, use `0.0.0.0` for LAN/remote access — trusted networks only) |
| `YURI_HOST` | Bind hostname for the Yuri web server (default: `127.0.0.1`; use `0.0.0.0` for LAN/remote access — trusted networks only) |
| `YURI_VERBOSE_REQUEST_LOGS` | Set to `true` to log every HTTP request; disabled by default to keep user logs small |
| `YURI_SKIP_API_COMPRESSION` | Set to `true` to disable gzip compression for `/api/*` responses |
| `YURI_COMPRESS_API` | Set to `true` to force `/api/*` compression, or `false` to disable it. Desktop runtime disables API compression by default to reduce local sidecar CPU use |

</details>

<details>
<summary>Bind managed OpenCode to LAN / Tailscale</summary>

```bash
YURI_OPENCODE_HOSTNAME=0.0.0.0 yuri --port 3000
```

**Security note:** binding to `0.0.0.0` exposes the server on all network interfaces — use only on trusted networks and protect with firewall rules or `--ui-password`.

</details>

**Optional env vars:**
```yaml
environment:
  UI_PASSWORD: your_secure_password
  YURI_UPDATE_API_URL: https://updates.example.com/v1/update/check # Primary compatible update-check service; Vercel and GitHub Releases provide fallback
```

**Data directory:** mount `data/` for persistent storage. Ensure permissions:
```bash
mkdir -p data/yuri data/opencode/share data/opencode/config data/ssh
chown -R 1000:1000 data/
```

</details>

<details>
<summary>Background & daemon mode</summary>

```bash
yuri             # Runs in background by default
yuri stop        # Stop background server
```

</details>

<details>
<summary>systemd service (VPN / LAN access)</summary>

Use `--foreground` to keep the CLI process alive so systemd (or any other process manager) can track and restart it. Combine with `OPENCODE_HOST` to connect to an OpenCode v2 instance running as a separate service.

**`~/.config/systemd/user/opencode.service`**
```ini
[Unit]
Description=OpenCode 2 Server

[Service]
Type=simple
ExecStart=opencode serve --port 4095
Environment="PATH=/home/linuxbrew/.linuxbrew/bin:/home/linuxbrew/.linuxbrew/sbin:/home/YOU/.local/bin:/home/YOU/.npm-global/bin:/usr/local/bin:/usr/bin:/bin"
Environment=SSH_AUTH_SOCK=%t/ssh-agent.socket
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

> **Why set `PATH` and `SSH_AUTH_SOCK`?**
> systemd user services start with a minimal environment — no shell profile is sourced.
> Without an explicit `PATH`, OpenCode won't find tools installed via Homebrew, npm, or `~/.local/bin`.
> Without `SSH_AUTH_SOCK`, git operations over SSH (push, pull, clone) will fail.
> `%t` expands to `$XDG_RUNTIME_DIR` (e.g. `/run/user/1000`), where most SSH agents write their socket.

**`~/.config/systemd/user/yuri.service`**
```ini
[Unit]
Description=Yuri Web Server
After=opencode.service

[Service]
Type=simple
ExecStart=yuri serve --port 3000 --host 0.0.0.0 --ui-password your-password --foreground
Environment="OPENCODE_HOST=http://localhost:4095"
Environment="OPENCODE_SKIP_START=true"
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now opencode yuri
```

`--host 0.0.0.0` is required to listen on all interfaces (the default is `127.0.0.1`). Use `--host <ip>` or `YURI_HOST=<ip>` to bind to a specific interface instead.

</details>

## What makes the web version special

- **Remote access** - LAN pairing and private relay with QR onboarding. Scan from your phone, start coding.
- **Mobile-first PWA** - optimized chat controls, keyboard-safe layouts, drag-to-reorder projects
- **Background notifications** - know when your agent finishes, even from another tab
- **Self-update** - update and restart from the UI, server settings stay intact
- **Cross-tab tracking** - session activity stays in sync across browser tabs

- LAN pairing and private relay for reaching a host that is not publicly exposed
- One-scan onboarding with pairing QR links
- Mobile-first experience: optimized chat controls, keyboard-safe layouts, and attachment-friendly UI
- Background notifications plus reliable cross-tab session activity tracking
- Built-in self-update + restart flow that keeps your server settings intact

## Tests

Run `bun run --cwd packages/web test` from the repository root. The command
checks the Node-compatible SQLite binding before running Vitest.

`test/setup.js` makes Supertest 7.2 request the test listener's address family.
This prevents ephemeral IPv6 test listeners from accidentally reaching a real
IPv4 application on the same port, notably on macOS. The dual-listener regression
in `test/supertest-loopback.test.js` covers the routing contract. Remove the
workaround when the installed Supertest version handles this contract itself.
Plugin fixtures isolate both `OPENCODE_CONFIG` and `OPENCODE_CONFIG_DIR`, then
restore the inherited environment; custom configuration does not replace the
global configuration discovery layer.

## License

MIT
