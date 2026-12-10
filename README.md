<p align="center">
  <img src="site/assets/brand/icon-512.webp" alt="Yuri app icon" width="144" height="144" />
</p>

<h1 align="center">Yuri</h1>

<p align="center">
  <strong>Native. Fast. Beautiful.</strong><br />
  Built on OpenCode with NSH &amp; Rust — zero Electron.<br />
  macOS · Windows · Linux CLI · iOS · iPadOS · Android · Apple Watch
</p>

<p align="center">
  <a href="README_ZH.md">中文</a> ·
  <a href="https://yuri.xiaobe.top/en/">Website</a> ·
  <a href="https://yuri.xiaobe.top/en/#downloads">Download</a> ·
  <a href="https://yuri.xiaobe.top/en/docs/">Handbook</a> ·
  <a href="https://stats.useyuri.top/">Live stats</a>
</p>

<p align="center">
  <img src="site/assets/shots/workspace-diff.webp" alt="Yuri native macOS desktop workspace with conversation, syntax-highlighted diff review, and staged Git tree" />
</p>

<p align="center">
  <img src="site/assets/shots/workspace-preview.webp" alt="Yuri native macOS desktop workspace with live interactive preview" />
</p>

## Highlights

- **Truly Native (Zero Electron):** Built with `NSH` and Rust — native AppKit (macOS), Win32 (Windows), UIKit & Live Activities (iOS / iPadOS), native Android, Apple Watch alerts, and a self-contained Linux CLI.
- **Built on OpenCode:** Full support for multi-provider models, Agents, Skills, slash commands, MCP, Magpie models, and `/goal` workflows.
- **Crafted for Focus:** macOS 26 & iOS 26 Liquid Glass surfaces, 20+ dark/light themes (Cursor, Tokyo Night, Vitesse, Nord, custom JSON), JetBrains Mono diffs, and built-in live preview.

## Performance & Benchmarks

Tested on the same **Apple M4 Pro** (12-core, 64 GB RAM, macOS) in a 60-module TypeScript repo with single-instance concurrency (full process tree sampled serially):

| Desktop ADE | 20-Task Peak RAM | Idle CPU | 5-Task Time | Cold Start |
| --- | ---: | ---: | ---: | ---: |
| **Yuri (Native / NSH)** | **454 MB** | **1.0%** | **3.9 s** | **210 ms** |
| Codex | 2,004 MB | 41.6% | 67.5 s | 5,123 ms |
| T3 Code | 2,153 MB | 35.9% | 67.7 s | 1,177 ms |
| Cursor | 4,060 MB | 47.9% | 25.2 s | 1,843 ms |

> **8.9× less peak RAM** than Cursor · **48× lower idle CPU** · **17.4× faster** than T3 Code · **210 ms cold start** · [Interactive benchmark](https://yuri.xiaobe.top/en/#native)

<details>
<summary>Full 7-ADE benchmark dataset</summary>

| Desktop ADE | Idle CPU | Idle RAM | 5-Task Time | 20-Task Peak RAM | Post-GC RAM | Cold TTI |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Yuri (Native / NSH)** | **1.0%** | **398 MB** | **3.9 s** | **454 MB** | **451 MB** | **210 ms** |
| DeepSeek Harness | 5.9% | 1,010 MB | 28.1 s | 994 MB | 813 MB | 641 ms |
| Paseo | 7.2% | 1,291 MB | 26.3 s | 1,164 MB | 1,034 MB | 1,596 ms |
| Yuri (Electron, legacy) | 7.8% | 1,452 MB | 14.5 s | 1,829 MB | 1,442 MB | 22,662 ms |
| Codex | 41.6% | 1,584 MB | 67.5 s | 2,004 MB | 1,626 MB | 5,123 ms |
| T3 Code | 35.9% | 1,828 MB | 67.7 s | 2,153 MB | 1,571 MB | 1,177 ms |
| Cursor | 47.9% | 3,392 MB | 25.2 s | 4,060 MB | 3,368 MB | 1,843 ms |

</details>

## What you can do

- **Code & Review:** Organize sessions by project, isolate changes with Git worktrees, inspect multi-hunk diffs, commit from the Git view, and preview localhost apps inline.
- **Remote Projects:** Mount Linux, Windows, or GPU servers via **SSH**, **LAN QR pairing**, or **E2EE Relay** — run directly on the remote host with zero local clones.
- **Multi-Channel IM Assistants:** Assign tasks from **WeChat, WeCom, Feishu, and DingTalk**, with persistent memory and live session receipt cards.
- **Mobile, Voice & Usage:** Hold-to-talk dictation, swipe to pin/archive, Dynamic Island & Apple Watch progress alerts, plus multi-provider spend, token trends, and quota tracking.
- **Autopilot:** Drive multi-step work with `/goal`, or run daily and Cron scheduled tasks with full execution logs.

<p align="center">
  <img src="site/assets/shots/en-m-home.webp" alt="Native iOS projects view" width="195" />
  <img src="site/assets/shots/en-m-usage.webp" alt="Native iOS usage and limits view" width="195" />
  <img src="site/assets/shots/en-m-assistants.webp" alt="Native iOS assistants view" width="195" />
  <img src="site/assets/shots/en-m-schedule.webp" alt="Native iOS schedules view" width="195" />
</p>

## Get started

1. [Install Yuri](https://yuri.xiaobe.top/en/#downloads) on macOS, Windows, or Linux. On mobile, [join Yuri Native on TestFlight](https://testflight.apple.com/join/rT1dvHjm) or install the Android APK.
2. Open a local or SSH project, connect a provider in Settings, and start a session.
3. To continue on mobile, [pair with your host](https://yuri.xiaobe.top/en/docs/connect-devices/) via LAN QR code or encrypted Relay.

Files and execution stay on the host. Remote access and scheduled tasks require the host to stay online.

## Guides

[First session](https://yuri.xiaobe.top/en/docs/quickstart/) · [Assistants](https://yuri.xiaobe.top/en/docs/assistants/) · [Mobile](https://yuri.xiaobe.top/en/docs/mobile/) · [Voice](https://yuri.xiaobe.top/en/docs/voice/)

[Goals](https://yuri.xiaobe.top/en/docs/session-goals/) · [Schedules](https://yuri.xiaobe.top/en/docs/scheduled-tasks/) · [SSH / Relay](https://yuri.xiaobe.top/en/docs/remote-instances/) · [Magpie](https://yuri.xiaobe.top/en/docs/magpie/) · [Troubleshooting](https://yuri.xiaobe.top/en/docs/troubleshooting/)

## Development

Requires Bun 1.3.14, Node.js 24, Rust, and an OpenCode 2 runtime.

```bash
git clone https://github.com/yee94/yuri.git
cd yuri
bun install
bun run --cwd packages/nsh desktop:dev
```

- **Native Desktop (macOS / Windows):** `bun run --cwd packages/nsh desktop:dev`
- **Native iOS Simulator:** `bun run --cwd packages/nsh ios:dev`
- **Gateway Server:** `bun run dev:web:server`

Repository layout:
- `packages/nsh` — native cross-platform client (iOS UIKit/Swift, Android, and Rust desktop host in `packages/nsh/desktop`)
- `packages/gateway` & `packages/gateway-native` — Effect v4 + Bun backend gateway with Rust native data-plane engine
- `packages/relay-native` — Rust Layer 1 private E2EE Relay & APNs Push Relay (native binary & Cloudflare Workers WASM)
- `packages/ui` — shared native-safe domain utilities, themes, and i18n
- `packages/web` — `@yuriai/web` CLI, self-contained Linux portable package, and `dist-gateway` distribution
- `site/` & `packages/docs` — official website and bilingual handbook

[Contributing](CONTRIBUTING.md) · [Report an issue](https://github.com/yee94/yuri/issues) · [Releases](https://github.com/yee94/yuri/releases)

## Acknowledgments

Built on the open-source foundations of [OpenChamber](https://github.com/openchamber/openchamber) and [OpenCode](https://opencode.ai).

[Elastic License 2.0 (ELv2)](LICENSE). Original copyright and license notices are retained in [NOTICE](NOTICE).
