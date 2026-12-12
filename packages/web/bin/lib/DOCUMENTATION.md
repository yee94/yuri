# CLI Module Map

This directory contains the non-entrypoint implementation for the Yuri CLI. `packages/web/bin/cli.js` should stay thin: it owns bootstrap, command wiring, top-level dispatch, signal/cancel handling, and compatibility exports. Domain logic belongs in these modules.

The self-hosted Relay CLIs live in `packages/relay-native/` (Rust native, recommended) and `packages/relay-server/` (legacy Node.js reference).

## Entrypoint Boundary

The CLI imports the synchronous Host brand-migration bootstrap before storage owners. Explicit custom/Preview data roots stay isolated. New installations export only `yuri`.

- `../cli.js`
  - Owns process bootstrap, package/version lookup, command table wiring, signal handlers, top-level error handling, and legacy exports used by tests or external consumers.
  - Injects runtime dependencies into command factories, such as `serveCommand`, `stopCommand`, package-manager loading, cancel cleanup, and foreground server state setters.
  - Should not grow command-specific behavior. If a new branch needs more than dispatch/wiring, move it here into a command or helper module instead.

## Command Modules

Command modules implement user-facing commands and preserve output contracts across interactive, non-TTY, `--quiet`, and `--json` modes. They should use `../cli-output.js` for presentation helpers and keep safety validation in command logic, not prompts.

- `commands-serve.js`
  - Implements `yuri serve`.
  - Owns OpenCode CLI checks, port resolution, log rotation, PID/instance registry writes, foreground/background server launch, startup summaries, and foreground shutdown behavior.
  - The Host process runs the compiled dual-runtime gateway bundle (`packages/web/dist-gateway/index.mjs`, built from `packages/gateway`), using built-in `bun:sqlite` on Bun or `node:sqlite` on Node.js >= 22.13 (no `better-sqlite3` native ABI).
  - The self-contained launcher passes `--title=yuri`; propagate that explicit title to its daemon so lifecycle identity checks continue to work after relocation to a directory not named Yuri.
  - Sets `YURI_RUNTIME=web` for ordinary CLI serve (foreground and daemon) so a leftover desktop env cannot host or probe the private relay. Preserves `YURI_RUNTIME=ssh-remote` when SSH manager already set it.
  - `--relay-host [url]` is valid only in the `ssh-remote` runtime. It enables the private relay host before startup, keeping the saved primary and extra endpoints. An explicit URL updates only the saved primary. `YURI_RELAY_URL` only seeds a missing primary. An unreadable settings file is never overwritten. Ordinary `web` serve rejects the flag.

- `commands-lifecycle.js`
  - Implements `yuri stop` and `yuri restart`.
  - Owns lifecycle stop/restart semantics, desktop-managed port rejection, unmanaged instance shutdown attempts, PID/instance cleanup, and restart reuse of stored instance options.
  - `restart` and CLI `update` reuse the discovered runtime and read Relay configuration from the Host settings; they do not replay the SSH opt-in.

- `commands-status.js`
  - Implements `yuri status`.
  - Formats discovered instances for human, quiet, and JSON output.

- `commands-logs.js`
  - Implements `yuri logs`.
  - Resolves log files, tails recent lines, and follows log output.

- `commands-startup.js`
  - Implements `yuri startup`.
  - Handles startup subcommand dispatch and presentation around the lower-level startup service helpers.

- `commands-connect-url.js`
  - Implements `yuri connect-url`.
  - Finds or starts a local instance and prints the browser/connect URL according to the selected output mode.
  - Emits a **pairing v2** link (`yuri://connect?v=2&p=<base64url>`): it creates a one-time pairing session in the shared store (`client-pairing-sessions.json`) and encodes the pairing id + secret + transport candidates. The client redeems the secret over whichever candidate connects first (`/api/client-auth/pairing/redeem`). No standalone token is embedded — the QR itself is the single-use credential.
  - The default form advertises the resolved server URL as a direct (lan/tunnel) candidate and folds in a relay candidate when the host relay is enabled, so one link works on-LAN and off-network.
  - `--relay` builds a relay-only pairing link (the sole candidate is the relay transport), for sharing with a device that is not on the host's network — no server URL, no auto-start. The relay endpoint follows the stored setting / `YURI_RELAY_URL` / the default, matching the running host; the host must be running with the relay enabled to serve the redeem over the tunnel.

- `commands-update.js`
  - Implements `yuri update`.
  - Loads the package-manager helper, performs update flow, and coordinates restart behavior after updates.
  - Self-contained Linux releases are not npm-owned: reject `yuri update` before any daemon shutdown or package-manager probing and point to the bundled release installer. SSH-managed portable Hosts align through desktop reconnect.
  - HTTP/Relay-initiated exact-version updates instead use the detached Host helper (`dist-gateway/cli-update-worker.mjs`, built from `packages/gateway/src/domains/ops/cli-update/`) through the `hostUpdateAdapter` that `serve` injects (daemon) or `yuri serve --foreground` injects (foreground Hosts report `registered_writable_daemon_required`), orchestrated by `packages/gateway/src/domains/ops/host-update.ts`; never invoke this command inside the serving process to update itself.

## Shared Helper Modules

These modules hold reusable, non-presentational logic for commands.

- `cli-args.js`
  - Argument parsing, defaults, help text, completion script generation, and typo suggestions.

- `cli-errors.js`
  - CLI exit codes and typed CLI errors.

- `cli-paths.js`
  - Data, run, log, and settings paths.

- `cli-process.js`
  - PID files, instance registry files, process identity checks, runtime metadata checks, and process termination helpers.

- `cli-lifecycle.js`
  - Instance discovery, live health probing, attachability checks, and status aggregation used by lifecycle/status commands.

- `cli-http.js`
  - HTTP helpers for health checks, shutdown requests, JSON API calls, and system info fetches.

- `cli-network.js`
  - Host resolution, URL building, LAN detection, unsafe browser port validation, and UI password/network exposure checks.

- `cli-ports.js`
  - Port availability checks and available-port resolution.

- `cli-log-files.js`
  - Log rotation, tail reads, and file-follow streaming.

- `cli-executables.js`
  - Executable path resolution and PATH lookup helpers.

- `cli-startup.js`
  - Native startup service detection, install/uninstall/status helpers, and platform-specific startup command execution.

## Placement Rules

- Add new CLI commands as `commands-*.js` modules and wire them from `cli.js`.
- Add reusable logic to the narrow helper module that owns the domain. Create a new helper module before mixing unrelated domains into an existing one.
- Keep command modules responsible for user-visible behavior and mode-specific output. Keep helper modules mostly output-free unless the helper exists specifically for CLI rendering.
- Preserve output contracts when moving code:
  - `--json` emits JSON only.
  - `--quiet` emits concise essential output.
  - Prompts are gated by `canPrompt(options)`.
  - Validation and policy run in every mode.
- Prefer dependency injection from `cli.js` for cross-command behavior, especially when one command needs another command's implementation.
- Do not import `cli.js` from modules in this directory. The dependency direction is `cli.js` -> command modules -> helper modules.

## Verification

For CLI behavior changes, run the focused CLI suite from `packages/web`:

```sh
bun run test -- bin/cli.test.js
```

Before finalizing source changes that affect CLI behavior, also run:

```sh
bun run type-check
bun run lint
```
