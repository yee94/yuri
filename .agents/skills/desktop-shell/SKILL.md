---
name: desktop-shell
description: Use when changing Electron main/preload code, desktop IPC, native windows, menus, dialogs, notifications, updater behavior, deep links, SSH, child processes, packaged startup, or Windows process spawning.
---

# Desktop Shell

## Read First

This skill covers the **Electron** desktop shell (`packages/electron/`). For the **NSH Rust desktop host** (`packages/nsh/desktop/`, macOS AppKit / Windows Win32), read `packages/nsh/DOCUMENTATION.md` and `packages/nsh/README.md` instead.

Read `packages/electron/README.md` and nearby `packages/electron` code before editing.

## Runtime Boundary

- Electron boots the compiled gateway bundle (`@yuriai/web` `dist-gateway/index.mjs`, built from `packages/gateway`) in the same Node process and loads the UI over loopback. Do not introduce a sidecar server process in Electron.
- Keep OpenCode feature backends and shared domain logic in `packages/gateway` or runtime APIs.
- Keep Electron focused on inherently native behavior: windows, menus, dialogs, notifications, updater, deep links, runtime host switching, privileged IPC, and SSH.
- Shared renderer-facing contracts belong in `packages/ui`; backend gateway behavior belongs in `packages/gateway` (bundled via `packages/web/dist-gateway/`).
- Electron remains the legacy desktop release target alongside the NSH Rust desktop app (`packages/nsh/desktop`).

## IPC And Security

1. Add a preload bridge shape only when renderer-facing capability changes.
2. Handle the native operation in `main.mjs`.
3. Gate privileged commands in the main process; renderer checks are not security boundaries.
4. Expose the narrowest payload and never expose filesystem, shell, tokens, or host secrets to remote pages.
5. Do not import Electron from shared UI code.

Remote runtime pages must not gain local desktop privileges. Treat deep links, host imports, stored credentials, and runtime switching as trust-boundary operations.

## Windows Background Processes

Non-user-visible child processes must never flash a console window.

- Spawn the target executable directly with `windowsHide: true`.
- Use `stdio: 'ignore'` for detached/background helpers and call `unref()` when they must outlive Electron.
- Avoid `cmd.exe /c`, batch shims, `taskkill`, `ping` delays, and pipelines that create console grandchildren. `windowsHide` reliably controls only the directly spawned process.
- Prefer native Node/Electron APIs when available.
- For delayed work that must survive app exit, spawn one first-level hidden helper, such as `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ...`; perform delay and work inside that process with cmdlets.
- Omit hidden-process behavior only for intentionally user-visible terminals or applications.

## Packaging And Lifecycle

- Keep native/external modules configured according to `packages/electron/README.md` and `bundle-main.mjs`.
- Preserve startup, quit, updater, notification, and deep-link behavior across development and packaged builds.
- Keep `autoUpdater.allowPrerelease = false` unless the user explicitly requests prerelease auto-update. Stable clients must not be offered GitHub prereleases / `-beta` builds; release isolation rules live in `docs/RELEASING.md` and `.opencode/commands/release.md`.
- Ensure cleanup tolerates partial startup and repeated shutdown signals.
- Do not infer readiness from stdout when an in-process callback or returned server handle exists.

## Validation

Run the Electron package lint command from `package.json` and focused Vitest files: `bunx vitest run --project @yuriai/electron <file>` or `bun run --cwd packages/electron test`. IndexedDB evidence tests spawn a real Electron window (`test:input-draft-indexeddb` / `test:transcript-durable-indexeddb`); run them only when that surface changed. For startup, preload, routing, or packaging changes, test both HMR development and bundled UI mode. For Windows process work, inspect the complete process tree and verify no console flash; a successful command alone is insufficient.
