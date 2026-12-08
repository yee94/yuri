# Contributing to Yuri

## Getting Started

Repository development uses **Bun 1.3.14**, **Node.js 24** (see `.nvmrc`), and **Rust** (edition 2024, for `packages/gateway-native`, `packages/relay-native`, and `packages/nsh/desktop`). For iOS builds, macOS with Xcode 26+ and the pinned NSH CLI (`packages/nsh/README.md`) are required.

```bash
git clone https://github.com/yee94/yuri.git
cd yuri
nvm use
bun install
```

## Dev Scripts

### Repository layout

- Keep workspace-wide configuration and contributor entrypoints at the root.
- Put executable maintenance helpers in `scripts/` and Vite helpers in `scripts/vite/`.
- Relay deployment files live in `deploy/relay/` (legacy Node) and `packages/relay-native/` (Rust native & Cloudflare Workers WASM).
- `deploy/dev/` contains optional local proxy examples.
- `.scratch/` is ignored local working material, not a versioned documentation directory.
- Declare business dependencies in their owning workspace. Root dependencies are reserved for shared tooling and workspace-wide overrides.
- The browser Vite entrypoint is `packages/web/vite.config.ts`; the backend gateway compiles from `packages/gateway` into `packages/web/dist-gateway/`.

Run commands from the project root unless a section says otherwise.

### NSH Native Client (`packages/nsh`)

```bash
bun run --cwd packages/nsh desktop:dev   # Rust desktop host + NSH hot-reload + local Gateway (isolated dev data)
bun run --cwd packages/nsh desktop:build # Package native desktop app (macOS / Windows)
bun run --cwd packages/nsh ios:dev       # iOS Simulator hot-reload (macOS + Xcode 26+)
bun run --cwd packages/nsh ios:build     # Build iOS Simulator .app
bun run --cwd packages/nsh android:build # Build Android APK
bun run --cwd packages/nsh nsh:check     # Type/syntax check NSH TSX
```

See [`packages/nsh/README.md`](./packages/nsh/README.md) and [`packages/nsh/DOCUMENTATION.md`](./packages/nsh/DOCUMENTATION.md) for toolchain setup and platform details.

### Backend Gateway & Rust Native Engines

```bash
bun run --cwd packages/gateway dev               # Run Effect v4 + Bun gateway directly
bun run --cwd packages/gateway type-check        # Type-check gateway TS
bun run --cwd packages/gateway test              # Run gateway Vitest suite
bun run --cwd packages/web build:gateway         # Bundle dist-gateway/ (Bun + Node >= 22.13)

cargo test --manifest-path packages/gateway-native/Cargo.toml
cargo clippy --manifest-path packages/gateway-native/Cargo.toml --all-targets -- -D warnings

bun run --cwd packages/relay-native test         # cargo test + native/wasm builds + Vitest
```

### Web

| Script | Description | Ports |
|--------|-------------|-------|
| `bun run dev` | Default web HMR dev flow (Vite + Gateway). | auto-selected dev ports |
| `bun run dev:web:full` | Vite build watcher + Gateway server. No HMR — manual refresh after changes. | `3001` (server + static) |
| `bun run dev:web:hmr` | Vite dev server + Gateway API. **Open the Vite URL for HMR**, not the backend. | `5180` (Vite HMR), `3902` (API) |
| `bun run start:web` | Start the packaged web/gateway server via `yuri serve`. | `3000` by default |

Both are configurable via env vars: `YURI_PORT`, `YURI_HMR_UI_PORT`, `YURI_HMR_API_PORT`. SQLite uses built-in `bun:sqlite` / `node:sqlite` (no `better-sqlite3` ABI rebuild needed).

### Desktop (Electron)

```bash
bun run electron:dev          # HMR web UI + Electron shell
bun run electron:dev:bundled  # Electron shell using built web assets
bun run electron:build        # Package desktop app for the current platform
```

Desktop supports macOS and Windows. The build output is written to `packages/electron/dist`.

macOS builds create `dmg` and `zip` files. You need Xcode/build tools for notarized packaging and icon asset work.

Windows builds create an NSIS installer. If signing env vars are not set, the build script makes an unsigned installer.

For desktop-specific details, see [`packages/electron/README.md`](./packages/electron/README.md).

### VS Code Extension

```bash
bun run vscode:dev      # Watch mode + Extension Development Host
bun run vscode:build    # Build extension + webview
bun run vscode:package  # Create a local .vsix package
```

`bun run vscode:dev` opens an Extension Development Host automatically. You can override the editor or workspace with `YURI_VSCODE_BIN` and `YURI_VSCODE_DEV_WORKSPACE`.

Example: `YURI_VSCODE_BIN=cursor bun run vscode:dev`.

### Shared UI (`packages/ui`)

No standalone app server. This is a source-level library used by Web, Desktop, and VS Code.

Useful package commands:

```bash
bun run build:ui
bun run type-check:ui
bun run lint:ui
```

## Build And Package Commands

| Command | What it does |
|---------|--------------|
| `bun run build` | Build all workspaces |
| `bun run build:web` | Build only `packages/web` |
| `bun run build:ui` | Build only `packages/ui` |
| `bun run build:electron` | Run Electron package build script without full packaging |
| `bun run electron:build` | Build packaged desktop app for the current OS |
| `bun run vscode:build` | Build the VS Code extension |
| `bun run vscode:package` | Package the VS Code extension as `.vsix` |
| `bun run pack:web` | Create a package archive for `@yuriai/web` |

## Platform Build Notes

You usually build desktop installers on the target platform.

macOS:

```bash
bun run electron:build
bun run release:test:intel
bun run release:test:arm
```

Windows:

```bash
bun run electron:build
```

Linux is supported for web/CLI development. A Linux desktop app is still planned, so Electron packaging is mainly macOS and Windows right now.

## Before Submitting

```bash
bun run lint                               # Brand audit, neutrality, and covered TS/JS ESLint
bun run --cwd packages/gateway type-check  # When touching packages/gateway
bun run --cwd packages/nsh nsh:check       # When touching packages/nsh
bun run build                              # Build workspace packages
```

For Rust crates (`packages/gateway-native`, `packages/relay-native`, `packages/nsh/desktop`), run `cargo clippy --manifest-path <Cargo.toml> --all-targets -- -D warnings` and `cargo test`.

For docs-only changes, run:

```bash
bun run check:legacy-brand
bun run check:repository-neutrality
bun run docs:validate   # When touching packages/docs/
```

## Code Style

- Functional React components only (in `packages/ui` / `packages/web`; `packages/nsh` uses NSH signals, not React)
- TypeScript strict mode — no `any` without justification
- Use existing theme colors/typography from `packages/ui/src/lib/theme/` — don't add new ones
- Components must support light and dark themes
- Prefer early returns and `if/else`/`switch` over nested ternaries
- Tailwind v4 for styling; typography via `packages/ui/src/lib/typography.ts`

## Pull Requests

1. Fork and create a branch
2. Make changes
3. Run the validation commands above
4. Submit PR with clear description of what and why

## Project Structure

```
packages/
  nsh/             Native client (iOS, Android, and Rust desktop host desktop/)
  gateway/         Effect v4 + Bun backend gateway (OpenCode 2, channels, plugins)
  gateway-native/  Rust native data-plane engine (E2EE, tunnel codec, FS scan, Git)
  relay-native/    Rust Layer 1 Private Relay & APNs Push (native binaries + Workers WASM)
  web/             Browser/PWA frontend (Vite), yuri CLI, and dist-gateway/ bundle
  ui/              Shared React components, hooks, stores, and theme system
  electron/        Legacy Electron desktop shell
  mobile/          Capacitor iOS/Android shell
  vscode/          VS Code extension (extension host + webview)
  relay-server/    Legacy Node.js Relay (parity/benchmark reference)
  docs/            Product handbook content
```

See [AGENTS.md](./AGENTS.md) for detailed architecture reference.

## Not a developer?

You can still help:

- Report bugs or UX issues — even "this felt confusing" is valuable feedback
- Test on different devices, browsers, or OS versions
- Suggest features or improvements via issues
- Help others in Discord

## Questions?

Open an [issue](https://github.com/yee94/yuri/issues).
