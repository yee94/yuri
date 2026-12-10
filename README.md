<p align="center">
  <img src="site/assets/brand/icon-512.webp" alt="Yuri app icon" width="144" height="144" />
</p>

<h1 align="center">Yuri</h1>

<p align="center">
  <strong>Native. Blazing fast. Beautifully crafted.</strong><br />
  Built on OpenCode with NSH &amp; Rust (zero Electron) — across macOS, Windows, Linux, iOS, Android, and Apple Watch.
</p>

<p align="center">
  <a href="README_ZH.md">中文</a> ·
  <a href="https://yuri.xiaobe.top/en/">Website</a> ·
  <a href="https://yuri.xiaobe.top/en/#downloads">Download</a> ·
  <a href="https://yuri.xiaobe.top/en/docs/">Handbook</a>
</p>

<p align="center">
  <img src="site/assets/shots/workspace-diff.webp" alt="Yuri native macOS desktop workspace with conversation, syntax-highlighted diff review, and staged Git tree" />
</p>

<p align="center">
  <img src="site/assets/shots/workspace-preview.webp" alt="Yuri native macOS desktop workspace with live interactive UI preview" />
</p>

## Why Yuri

- **Truly Native — Zero Electron or WebView Bloat:** Built directly on platform-native UI and Rust (`NSH` + `AppKit` on macOS, `Win32` on Windows, `UIKit` / Swift with Live Activities on iOS & iPadOS, native Android, Apple Watch APNs alerts, and a self-contained Linux CLI).
- **Blazing Performance Under Heavy Concurrency:** Rust native data-plane (`packages/gateway-native`) and Effect v4 + Bun gateway (`packages/gateway`) keep memory tiny, cold start instantaneous, and multi-session streaming smooth even with 20 concurrent agents.
- **Beautifully Crafted for Focus:** macOS 26 & iOS 26 Liquid Glass surfaces, JetBrains Mono syntax-highlighted diffs, fluid streaming motion, 20+ curated dark and light themes (Cursor, Tokyo Night, Vitesse, Nord, custom JSON palettes), and a high-density 3-column workspace that stays out of your way.

## Benchmarks

Single-instance concurrency benchmark across 7 desktop ADEs on the same **Apple M4 Pro** (12-core, 64 GB RAM, macOS, 60-module TypeScript repo, full process tree sampled serially):

| Desktop ADE | Idle CPU | Idle RAM | 5-Task Time | 20-Task Peak RAM | Post-GC RAM | Cold TTI |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Yuri (Native / NSH)** | **1.0%** | **398 MB** | **3.9 s** | **454 MB** | **451 MB** | **210 ms** |
| DeepSeek Harness | 5.9% | 1,010 MB | 28.1 s | 994 MB | 813 MB | 641 ms |
| Paseo | 7.2% | 1,291 MB | 26.3 s | 1,164 MB | 1,034 MB | 1,596 ms |
| Yuri (Electron, legacy) | 7.8% | 1,452 MB | 14.5 s | 1,829 MB | 1,442 MB | 22,662 ms |
| Codex | 41.6% | 1,584 MB | 67.5 s | 2,004 MB | 1,626 MB | 5,123 ms |
| T3 Code | 35.9% | 1,828 MB | 67.7 s | 2,153 MB | 1,571 MB | 1,177 ms |
| Cursor | 47.9% | 3,392 MB | 25.2 s | 4,060 MB | 3,368 MB | 1,843 ms |

> **8.9× less peak memory** than Cursor · **48× lower idle CPU** · **17.4× faster** than T3 Code · **210 ms cold start**.

## What you can do

- **Code and review at native speed:** organize project sessions, isolate changes with Git worktrees, inspect multi-hunk syntax-highlighted diffs, stage/commit from the Git tree, and open live interactive previews.
- **Mount remote servers in one sidebar:** connect Linux, Windows, or GPU boxes over SSH or end-to-end encrypted Relay (`packages/relay-native`) and run edits and tests directly on the remote host without cloning locally.
- **Delegate to persistent assistants:** give each assistant a dedicated role and memory, connect to **WeChat, WeCom, Feishu, and DingTalk**, and track work through session receipt cards.
- **Automate and stay in flow:** use `/goal` for multi-step outcomes, run daily or Cron scheduled tasks with full logs, and check live progress on iOS Lock Screen, Dynamic Island, or Apple Watch.
- **Speak and pick up anywhere:** hold-to-talk dictation on both desktop and mobile, swipe to pin or archive, and share links, text, or images from other mobile apps.
- **Bring your own stack:** configure models, Agents, Skills, commands, and MCP; connect Magpie-backed models and aggregate account usage.

<p align="center">
  <img src="site/assets/shots/en-m-home.webp" alt="Native iOS projects view" width="220" />
  <img src="site/assets/shots/en-m-assistants.webp" alt="Native iOS assistants view" width="220" />
  <img src="site/assets/shots/en-m-schedule.webp" alt="Native iOS schedules view" width="220" />
</p>

## Get started

1. [Install Yuri](https://yuri.xiaobe.top/en/#downloads) on macOS, Windows, or Linux (or join iOS TestFlight / install Android APK).
2. Open a project (local or over SSH), connect a provider in Settings, choose a model, and start a session.
3. To continue on your phone, [pair it with that host](https://yuri.xiaobe.top/en/docs/connect-devices/) via LAN QR code or encrypted Relay.

Files and execution stay on the host. Remote access and scheduled work require it to remain online.

## Guides

[First session](https://yuri.xiaobe.top/en/docs/quickstart/) · [Assistants](https://yuri.xiaobe.top/en/docs/assistants/) · [Mobile](https://yuri.xiaobe.top/en/docs/mobile/) · [Voice](https://yuri.xiaobe.top/en/docs/voice/)

[Goals](https://yuri.xiaobe.top/en/docs/session-goals/) · [Schedules](https://yuri.xiaobe.top/en/docs/scheduled-tasks/) · [SSH / Relay](https://yuri.xiaobe.top/en/docs/remote-instances/) · [Magpie](https://yuri.xiaobe.top/en/docs/magpie/) · [Troubleshooting](https://yuri.xiaobe.top/en/docs/troubleshooting/)

## Development

Requires Bun 1.3.14, Node.js 24, Rust (for the native desktop host, gateway data-plane, and relay crates), and an OpenCode 2 runtime.

```bash
git clone https://github.com/yee94/yuri.git
cd yuri
bun install
bun run --cwd packages/nsh desktop:dev
```

- **Native Desktop (macOS / Windows):** `bun run --cwd packages/nsh desktop:dev`
- **Native iOS Simulator:** `bun run --cwd packages/nsh ios:dev`
- **Gateway Server:** `bun run dev:web:server`

Architecture overview:
- `packages/nsh` — native cross-platform client (iOS UIKit/Swift, Android, and Rust desktop host in `packages/nsh/desktop`)
- `packages/gateway` & `packages/gateway-native` — Effect v4 + Bun backend gateway backed by the Rust native data-plane engine (E2EE tunnel codec, fast filesystem/Git snapshot)
- `packages/relay-native` — Rust native Layer 1 Private Relay & APNs Push Relay (native binary & Cloudflare Workers WASM)
- `packages/ui` — shared native-safe domain utilities, themes, and i18n
- `packages/web` — `@yuriai/web` CLI, self-contained Linux portable package, and `dist-gateway` distribution
- `site/` & `packages/docs` — official website and bilingual handbook

[Contributing](CONTRIBUTING.md) · [Report an issue](https://github.com/yee94/yuri/issues) · [Releases](https://github.com/yee94/yuri/releases)

## Acknowledgments

Built on the open-source foundations of [OpenChamber](https://github.com/openchamber/openchamber) and [OpenCode](https://opencode.ai).

[Elastic License 2.0 (ELv2)](LICENSE). Original copyright and license notices are retained in [NOTICE](NOTICE).
