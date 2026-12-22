# Yuri Agent Guide

## Purpose

Yuri provides shared web, desktop, VS Code, hosted-mobile, and native-mobile UI surfaces for OpenCode.

This file contains only always-on repository rules and routing. Detailed workflows belong to project skills and module documentation.

## Instruction Order

Before editing:

1. Follow this root guide.
2. Load every matching project skill.
3. Read the nearest `DOCUMENTATION.md` and package `README.md` when present.
4. Follow local code and test precedent.

If these sources materially conflict, stop and resolve the conflict instead of silently choosing one.

## Runtime Boundaries

- `packages/nsh`: native client (iOS, Android, and Rust desktop host `packages/nsh/desktop` on macOS AppKit / Windows Win32). Native signals own its UI/sync state; Swift/Java/Rust hosts own credentials, transport, local PTY, and native voice. Read `packages/nsh/DOCUMENTATION.md` and `packages/nsh/README.md` before changes; shared React Hook/store rules apply to `packages/ui`, not NSH.
- `packages/gateway`: Effect v4 + Bun TypeScript backend gateway (shared-service or built-in OpenCode 2, multi-runtime tenant orchestration, full 8-domain parity including WeCom/WeChat/Lark/DingTalk assistant channels, Yuri/OpenCode plugin host). Replaces the removed Node.js Express `packages/web/server/`. See `packages/gateway/DOCUMENTATION.md`, `docs/adr/0002-effect-v4-rust-gateway.md`, and `docs/specs/yuri-backend-gateway.md`.
- `packages/gateway-native`: Rust native data-plane engine (byte-compatible Relay E2EE & tunnel codec, fast filesystem/content scanner & fingerprinting, fast read-only Git status/diff/worktree snapshot) exposed via C-ABI FFI (`bun:ffi`) and standalone NDJSON sidecar binary (`yuri-gateway-native`). See `packages/gateway-native/DOCUMENTATION.md`.
- `packages/relay-native`: Rust native Layer 1 Private Relay & APNs Push Relay (`crates/relay-core` Sans-I/O + native binaries `yuri-relay`/`yuri-push-relay` + Cloudflare Workers WASM `worker/`). Drop-in replacement for `packages/relay-server`. See `packages/relay-native/DOCUMENTATION.md` and `docs/adr/0003-rust-native-relay.md`.
- `packages/web`: browser/PWA frontend (`src/`), `yuri` CLI (`bin/`), and the compiled dual-runtime gateway distribution boundary (`dist-gateway/`, built from `packages/gateway`). No longer contains legacy `server/` source.
- `packages/ui`: shared React UI, state, sync, and runtime contracts for browser, Electron, VS Code, and Capacitor surfaces.
- `packages/electron`: legacy Electron desktop shell and privileged IPC boundary; loads `@yuriai/web` (`dist-gateway/index.mjs`) in-process via `startWebUiServer`.
- `packages/vscode`: extension host, webview, and runtime bridge.
- `packages/mobile`: Capacitor iOS/Android shell bundling the mobile web surface.
- `packages/relay-server`: legacy Node.js Relay & Workers implementation retained for contract/benchmark parity.
- `packages/docs`: product documentation; not a Bun workspace.

Shared UI calls official OpenCode APIs through `@opencode-ai/sdk/v2` / `@opencode/client`. Yuri-owned capabilities use `RuntimeAPIs`, `runtimeFetch`, and shared browser/realtime transport helpers. Server-side upstream integrations belong in `packages/gateway`.

Electron starts the Yuri gateway in-process, never as a sidecar. Development may load loopback/HMR UI; packaged builds load staged assets through `yuri-ui://` while the loopback server remains the API backend. Keep domain backends in `packages/gateway` unless behavior is inherently native.

Shared React UI contracts must define intentional behavior for every applicable runtime: web, Electron, VS Code, hosted mobile, and Capacitor mobile.

Desktop Electron release work belongs in `packages/electron/`. Release artifacts and repository links use `yee94/yuri`. Ship or update a version: default `v*` (desktop + APK + same-version OTA; Relay is decoupled into standalone `relay-native/v*` / `relay/v*` workflows) so first-time downloaders have installers. Full releases send YuriAI and Yuri Native to their own TestFlight internal groups. Only stable Yuri Native builds go to TestFlight external review. The shared OTA shell floor rises only on native mode. `mobile-beta/v*` is only for explicit mobile-web-only OTA; `nsh-beta/v*` and `nsh-stable/v*` for unified NSH PC + Mobile OTA-only (skipping all native/Rust builds); `relay-native/v*` for standalone Rust Relay releases. See `docs/RELEASING.md` § 先选产物 and `.opencode/commands/release.md`. Semver prereleases (`X.Y.Z-beta.N` / any version with `-`) must publish as GitHub prereleases and never enter stable auto-update feeds (`/releases/latest` or `deploy/update-service/release-manifest.json`). Every OTA publish must pass `scripts/mobile-ota/verify-detectability.mjs` on both Vercel and EdgeOne.

## Native, Rust & Debug Toolchains

- **SQLite (zero C++ ABI):** `packages/gateway` uses built-in `bun:sqlite` (primary) and `node:sqlite` (Node >= 22.13 / Vitest fallback). `better-sqlite3` is removed; do not run `ensure-node-better-sqlite3.mjs` for new gateway/NSH work.
- **Rust crates:**
  - `packages/gateway-native`: `cargo test --manifest-path packages/gateway-native/Cargo.toml`, `cargo clippy --manifest-path packages/gateway-native/Cargo.toml --all-targets -- -D warnings`, `cargo build --release --manifest-path packages/gateway-native/Cargo.toml`, and `bun packages/gateway-native/scripts/cross-compat.mjs`.
  - `packages/relay-native`: `bun run --cwd packages/relay-native test` (runs `cargo test`, native + wasm builds, and Vitest) and `cargo clippy --manifest-path packages/relay-native/Cargo.toml --workspace --all-targets -- -D warnings`.
  - `packages/nsh/desktop`: `cargo check --manifest-path packages/nsh/desktop/Cargo.toml` and `cargo clippy --manifest-path packages/nsh/desktop/Cargo.toml --all-targets -- -D warnings`.
- **Local debugging:**
  - NSH Desktop hot-reload: `bun run --cwd packages/nsh desktop:dev` (rebuilds `dist-gateway`, runs `nsh dev --server-only --release`, isolates data under `com.yee94.yuri.nsh.dev` with `YURI_DEV=1` so it never hijacks the production Relay lock).
  - NSH iOS Simulator hot-reload: `bun run --cwd packages/nsh ios:dev` (requires macOS + Xcode 26+ + pinned `NSH_BIN`).
  - Gateway standalone dev: `bun run --cwd packages/gateway dev` (or `bun run dev:web:hmr` for Vite HMR + Gateway API).

## Always-On Constraints

- Yuri publishing is blocked until the identity, signing, update-origin, and native-install evidence in `docs/RELEASING.md` is complete. `yee94/yuri`, `@yuriai`, `yee94.yuri`, and `com.yee94.yuri` are candidate identities, not verified external resources. Release jobs require `YURI_RELEASE_IDENTITIES_VERIFIED=true`; the first migration release includes native installers.

- Do not modify `../opencode`; it is a separate repository.
- Do not run git or GitHub commands unless the user explicitly asks.
- Do not add dependencies unless explicitly requested.
- Never add or log secrets, bearer tokens, pairing credentials, or sensitive user data.
- Keep repository artifacts free of personal domains, machine paths, and container-registry namespaces; use neutral examples and environment-driven deployment references.
- Keep changes minimal and preserve unrelated worktree changes.
- All primary action buttons follow `packages/ui/src/components/ui/DOCUMENTATION.md#default-action-buttons`; use the shared neutral solid `Button` default across desktop and mobile, including new features.
- Enforce security and correctness in core/runtime logic, not only UI visibility or prompts.
- Keep entrypoints and bridges thin; place domain logic in focused owning modules.
- Update owning documentation when module ownership, contracts, or invariants change.

## Correctness Invariants

- Prefer authoritative state over heuristics.
- Derive live activity from live channels, not persisted history.
- Scope temporary fallbacks narrowly and clear them when authoritative state arrives.
- Never let fetch failure masquerade as authoritative empty success.
- Make partial results, rollback, cleanup, and stale-data behavior explicit.
- One failed entity must not erase or block unrelated complete entities.
- Rank a collection by its order source, not by identity, unless identity order is the contract.
- Runtime-specific differences must be intentional and visible in code.

## UI State and Runtime Ownership

- TanStack Query owns runtime-scoped pull server state.
- `@reactuses/core` is installed and owns standard browser, DOM, event, timer, observer, and storage interaction Hooks.
- Zustand and component state own UI selections, drafts, and mutation orchestration.
- `RuntimeAPIs`, `runtimeFetch`, and relay transports own cross-runtime and realtime boundaries.
- Use `useEffect` to synchronize external systems. Calculate derived values during render and trigger mutations from event handlers.
- Shared UI never uses `React.useCallback` or `useCallback`. Event handlers and callbacks passed to child components or external subscriptions with stable identity requirements use `@reactuses/core` `useEvent`.
- Render-phase selectors, synchronous derived calculations, and callback factories use `useMemo`, module-level pure functions, or ordinary functions. `useEvent` is reserved for event-time callbacks because its latest implementation changes during the layout phase.
- Effect rerun conditions express their real semantic dependencies. `useEvent` identity never controls an effect's rerun condition.

## Session Index and Performance Invariants

- Composer responsiveness is a release-blocking invariant. Changes to input handlers, draft subscriptions, autocomplete, adjacent controls, or their shared stores must load `performance-engineering` and follow the input budget and verification contract in `packages/ui/src/composer/DOCUMENTATION.md#input-responsiveness-contract`.
- The runtime session index is SQLite-backed and owns durable cold-start session summaries.
- The server-owned refresh scheduler performs bounded directory refreshes; session content, child-session, and message mutations preempt index refresh work.
- Sidebar list ownership remains index-driven. Display snapshots stay bounded, while catalog-wide cleanup uses the authoritative full catalog.
- Cross-directory selectors subscribe to narrow child-store fields. Per-session status readers subscribe only to their session entry.
- Preserve stable references for unchanged state and isolate high-frequency consumers from shell and layout subscribers.

## Documentation Discovery

Before changing a module, search for the nearest `DOCUMENTATION.md`; before package-level work, read its `README.md`. Discover docs dynamically under `packages/**/DOCUMENTATION.md` rather than relying on a static exhaustive map.

High-value anchors:

- NSH native client (iOS / Android / Rust Desktop): `packages/nsh/DOCUMENTATION.md`, `packages/nsh/README.md`
- Backend Gateway (Effect v4 + Bun): `packages/gateway/DOCUMENTATION.md`, `packages/gateway/README.md`
- Rust Gateway Native Engine (FFI / sidecar): `packages/gateway-native/DOCUMENTATION.md`
- Rust Native Relay (Docker / Workers WASM): `packages/relay-native/DOCUMENTATION.md`, `packages/relay-native/README.md`
- App router (path mode): `packages/ui/src/router/DOCUMENTATION.md`
- Sync: `packages/ui/src/sync/DOCUMENTATION.md`
- Stores: `packages/ui/src/stores/DOCUMENTATION.md`
- Shared UI primitives (Select / searchable pickers, dialogs, mobile sheets): `packages/ui/src/components/ui/DOCUMENTATION.md`
- CLI: `packages/web/bin/lib/DOCUMENTATION.md`
- VS Code runtime: `packages/vscode/src/DOCUMENTATION.md`
- Electron: `packages/electron/README.md`
- Mobile (Capacitor): `packages/mobile/README.md`
- Releases (default `v*`, `nsh-beta/v*`, `relay-native/v*`): `docs/RELEASING.md`, `.opencode/commands/release.md`
- Update feed: `deploy/update-service/README.md`
- Tests (Vitest projects): `vitest.config.ts`

## Project Skills

Project skills live under `.agents/skills/*/SKILL.md`. Before editing, load every matching skill; multiple skills may apply. Skills are canonical for their detailed workflows and checklists.

| Trigger | Required skill |
|---|---|
| Any source, dependency, export, build-config, generated-asset, package-contract, or module-ownership change | `yuri-change-discipline` |
| CLI commands, prompts, terminal output, non-TTY, `--quiet`, or `--json` behavior | `clack-cli-patterns` |
| Shared UI data access, React Hooks, `@tanstack/react-query`, query keys/cache/invalidation, `@reactuses/core`, browser Hooks, OpenCode SDK, `RuntimeAPIs`, runtime fetch/auth/URLs, bridges/proxies, runtime switching, or server API routes | `ui-api-decoupling` |
| Electron main/preload, IPC, native UI, updater, deep links, SSH, packaging, or child processes | `desktop-shell` |
| Session sync, bootstrap/reconnect, reducers, polling, optimistic state, queues, live status, reconciliation, or directory-scoped caches | `sync-state-invariants` |
| Composer input/adjacent controls, render/store/event hot paths, large lists, caching/indexing, high CPU/memory, lag, jank, freezes, or performance regressions | `performance-engineering` |
| Transcript scrolling, history prepend/load-more, reading anchors, auto-follow, row render keys, or a viewport that jumps | `scroll-anchoring` |
| WebSocket, SSE, streaming transport, runtime transport internals, or private relay | `relay-transport` |
| UI components, styling, colors, buttons, or icons | `theme-system` |
| User-facing or accessible UI text, labels, aria, toasts, dialogs, or navigation copy | `locale-ui-patterns` |
| Settings UI, settings dialogs, configuration surfaces, or settings search | `settings-ui-patterns` |
| Sortable or drag-to-reorder behavior, especially `@dnd-kit` and touch/wrapping layouts | `drag-to-reorder` |
| iOS Simulator build, launch, preview, gestures, or `serve-sim` control | `serve-sim` |

Pure code-reading or explanation does not require implementation skills unless needed to interpret a specialized subsystem.

## Tests

Primary JS/TS workspace suites (`@yuriai/ui`, `@yuriai/gateway`, `site`) run natively on Bun 1.5+ `bun test` (`bunfig.toml`). Packages requiring Node CLI runtime testing, custom Vite plugins, Chrome CDP, or Node-runtime parity (`@yuriai/web`, `@yuriai/nsh`, `@yuriai/relay-native`, `@yuriai/update-service`, and `@yuriai/ui` `test:avatar-performance`) run on Vitest 4 (`vitest.config.ts`). Rust crates run on `cargo test`.

| Command | Scope |
|---|---|
| `bun run --cwd packages/<pkg> test` | That package's full test suite (`bun test` for `ui`/`gateway`; Vitest for `web`/`nsh`; Rust + Vitest for `relay-native`) |
| `bun run --cwd packages/<pkg> test -- <file>` | Focused test run in a `bun test` package |
| `bunx vitest run --project <name> <file>` | Focused Vitest run (or `test:vitest` for explicit Node.js `node:sqlite` parity in `gateway`) |
| `bun run test:ui` | `@yuriai/ui` (`bun test --conditions=browser --isolate=modules --parallel=4`) |
| `bun run test` | Every workspace package `test` script |
| `cargo test --manifest-path packages/<crate>/Cargo.toml` | Rust crate tests (`gateway-native`, `relay-native`, `nsh/desktop`) |

Vitest project names (`vitest.config.ts`): `@yuriai/ui`, `@yuriai/gateway`, `@yuriai/web`, `@yuriai/nsh`, `@yuriai/relay-native`, `@yuriai/update-service`.

- New JS/TS tests import from `vitest` (natively supported by Bun 1.5+ `bun test` and Vitest 4). Module mocks that must beat static imports use `vi.hoisted` + `vi.mock`, not `mock.module`.
- `packages/ui` uses `happy-dom` (`packages/ui/bunfig.toml`) and `--conditions=browser` (required for `solid-js`). Do not read local files with `new URL(..., import.meta.url)` (not a `file:` URL); use `path.join(path.dirname(fileURLToPath(import.meta.url)), ...)`.
- `packages/gateway` tests default to `bun test --isolate=modules --parallel=4` (`bun:sqlite` + `bun:ffi`); run `bun run --cwd packages/gateway test:vitest` when explicitly verifying the Node.js `node:sqlite` fallback path.
- Electron IndexedDB evidence tests spawn a real Electron window: `bun run --cwd packages/electron test:input-draft-indexeddb` / `test:transcript-durable-indexeddb`. Skip them unless that surface changed.

## Validation

- Legacy identity changes must pass `bun run check:legacy-brand`. Maintain exact path, full-line and count entries in `docs/legacy-brand-exceptions.json`; normal product defaults and writes are not migration exceptions.
- Repository neutrality: `bun run check:repository-neutrality` must stay green.
- Bun 1.5+ toolchain contract: `bun run check:bun-toolchain` enforces pinned Bun 1.5+, capped `bun lint --no-script --threads=4`, and rejects retired ESLint/Prettier/Biome packages or configs.
- Use `package.json` scripts as the command source of truth, noting the current coverage boundaries:
  - **Lint (`bun run lint`)**: runs `check:legacy-brand`, `check:repository-neutrality`, `check:bun-toolchain`, and workspace `lint` scripts (`bun lint --no-script --threads=4` configured in root `bunfig.toml` for `ui` and `gateway`, `node --check` for `web`, and Cargo/`bun check` for `relay-native`). It does **not** cover `packages/nsh`, `packages/gateway-native`, or `packages/nsh/desktop`. Validate those directly with `bun run --cwd packages/nsh nsh:check` and `cargo clippy --manifest-path <Cargo.toml> --all-targets -- -D warnings`.
  - **Type-check (`bun run type-check`)**: uses Bun 1.5+ native `bun check --no-script` for `packages/ui`, `packages/gateway`, and `packages/relay-native/worker`. `packages/nsh` keeps `nsh:check`.
  - **Dead code (`bun run dead-code`)**: runs `knip` on legacy JS/TS workspaces (`ui`, `web`, `vscode`, `electron`, `relay-server`, and `nsh` TS only). It does **not** cover `packages/gateway`, `packages/gateway-native`, `packages/relay-native`, or Rust code (use `cargo clippy` / `rustc` `dead_code` lints for Rust). Treat `bun run dead-code` as an advisory check only when adding/removing/renaming files or exports in covered TS/JS workspaces.
- Prefer focused `bun test` / Vitest / `cargo test` runs for the touched surface, then the owning package `test` script when the contract is broader.
- For docs-only or isolated config changes, run the narrowest relevant validation (`bun run check:legacy-brand`, `bun run check:repository-neutrality`, and `bun run docs:validate` when `packages/docs/` changes).
- Report exactly what was and was not validated. Static checks alone do not prove runtime, relay, performance, or platform correctness.

## Agent skills

### Issue tracker

Tickets live as local Markdown under `.scratch/<feature>/issues/`. See `docs/agents/issue-tracker.md`.

### Domain docs

Use a single `CONTEXT.md` and `docs/adr/`. See `docs/agents/domain.md`.
