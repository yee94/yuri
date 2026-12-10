<p align="center">
  <img src="site/assets/brand/icon-512.webp" alt="Yuri 应用图标" width="144" height="144" />
</p>

<h1 align="center">Yuri</h1>

<p align="center">
  <strong>原生、极速、克制之美。</strong><br />
  基于 OpenCode，以 NSH 与 Rust 原生构建（零 Electron）——支持 macOS、Windows、Linux、iOS、Android 与 Apple Watch。
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="https://yuri.xiaobe.top/">官网</a> ·
  <a href="https://yuri.xiaobe.top/#downloads">下载</a> ·
  <a href="https://yuri.xiaobe.top/docs/">使用手册</a>
</p>

<p align="center">
  <img src="site/assets/shots/workspace-diff.webp" alt="Yuri 原生 macOS 桌面工作区：高密度对话流、语法高亮 Diff 审查与 Git 暂存树" />
</p>

<p align="center">
  <img src="site/assets/shots/workspace-preview.webp" alt="Yuri 原生 macOS 桌面工作区：对话流与实时交互页面预览" />
</p>

## 为什么选择 Yuri

- **彻底原生，告别 Electron 与 WebView 负担**：macOS 原生 AppKit、Windows 原生 Win32、iOS / iPadOS 原生 UIKit 与灵动岛、原生 Android、Apple Watch 实时推送，加上零依赖自包含 Linux CLI——每一端都贴合系统原生手感。
- **高并发下的极致性能**：Rust 原生数据面引擎（`packages/gateway-native`）搭配 Effect v4 + Bun 网关（`packages/gateway`），20 路并发会话仍保持超低内存与丝滑帧率，冷启动仅 210 ms。
- **为专注打磨的原生美学**：macOS 26 / iOS 26 液态玻璃质感、JetBrains Mono 语法高亮 Diff、自然流畅的流式回复动效、20+ 套深浅色主题（Cursor、Tokyo Night、Vitesse、Nord 及自定义 JSON），呈现克制、清晰的三栏高密度工作空间。

## 性能实测

同一台 **Apple M4 Pro**（12 核 · 64 GB RAM · macOS）下，在 60 模块 TypeScript 仓库内单实例跑通 5/10/20 路全量并发，整棵进程树串行独占采样对比 7 款桌面 ADE：

| 桌面 ADE | 空载 CPU | 空载内存 | 5 路并发耗时 | 20 并发峰值内存 | Post-GC 稳态 | 冷启动 TTI |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Yuri (Native / NSH)** | **1.0%** | **398 MB** | **3.9 s** | **454 MB** | **451 MB** | **210 ms** |
| DeepSeek Harness | 5.9% | 1,010 MB | 28.1 s | 994 MB | 813 MB | 641 ms |
| Paseo | 7.2% | 1,291 MB | 26.3 s | 1,164 MB | 1,034 MB | 1,596 ms |
| Yuri (Electron，旧版) | 7.8% | 1,452 MB | 14.5 s | 1,829 MB | 1,442 MB | 22,662 ms |
| Codex | 41.6% | 1,584 MB | 67.5 s | 2,004 MB | 1,626 MB | 5,123 ms |
| T3 Code | 35.9% | 1,828 MB | 67.7 s | 2,153 MB | 1,571 MB | 1,177 ms |
| Cursor | 47.9% | 3,392 MB | 25.2 s | 4,060 MB | 3,368 MB | 1,843 ms |

> 峰值内存**低于 Cursor 8.9×** · 空载 CPU **低 48×** · 并发完成**快于 T3 Code 17.4×** · **210 ms 冷启动**。

## 可以做什么

- **原生级编程与代码审查**：按项目组织会话，用 Git Worktree 隔离改动，查看多段语法高亮 Diff、暂存并提交，同时支持实时交互预览。
- **多台服务器挂进同一侧边栏**：通过 SSH 或端到端加密中继（`packages/relay-native`）直接挂载 Linux、Windows 与 GPU 服务器目录，改码与测试留在远端原机执行，无需本地整库克隆。
- **多渠道常驻个人助理**：为助理配置独立角色与记忆，接入**微信、企业微信、飞书、钉钉**，派活后通过会话回执卡随时跟进。
- **自动推进与全端提醒**：用 `/goal` 持续推进多步目标，按天或 Cron 定时执行巡检任务；运行状态与审批提醒实时同步至 iOS 锁屏、灵动岛与 Apple Watch。
- **桌面与手机同款按住说话**：两端均支持按住口述需求、松手成字或上滑发送；手机端单手左滑置顶/归档，并支持从其他 App 系统分享文字、链接与图片。
- **自由接入模型与工具**：灵活配置模型、Agent、Skills、命令与 MCP，支持接入 Magpie 模型并聚合查看账号用量。

<p align="center">
  <img src="site/assets/shots/m-home.webp" alt="原生 iOS 项目页" width="220" />
  <img src="site/assets/shots/m-assistants.webp" alt="原生 iOS 助理页" width="220" />
  <img src="site/assets/shots/m-schedule.webp" alt="原生 iOS 计划页" width="220" />
</p>

## 开始使用

1. 在 macOS、Windows 或 Linux 上[安装 Yuri](https://yuri.xiaobe.top/#downloads)（移动端可加入 iOS TestFlight 或安装 Android APK）。
2. 打开本机或 SSH 远端项目，在设置中连接模型提供商，选好模型即可开始会话。
3. 需要在手机上随时接手时，通过局域网扫码或加密中继[配对这台主机](https://yuri.xiaobe.top/docs/connect-devices/)。

文件与代码执行始终留在主机上，远程访问与定时任务需要主机保持在线。

## 使用指南

[第一次会话](https://yuri.xiaobe.top/docs/quickstart/) · [个人助理](https://yuri.xiaobe.top/docs/assistants/) · [手机](https://yuri.xiaobe.top/docs/mobile/) · [语音](https://yuri.xiaobe.top/docs/voice/)

[目标](https://yuri.xiaobe.top/docs/session-goals/) · [计划任务](https://yuri.xiaobe.top/docs/scheduled-tasks/) · [SSH / Relay](https://yuri.xiaobe.top/docs/remote-instances/) · [Magpie](https://yuri.xiaobe.top/docs/magpie/) · [问题排查](https://yuri.xiaobe.top/docs/troubleshooting/)

## 参与开发

需要 Bun 1.3.14、Node.js 24、Rust（用于 NSH 桌面宿主、原生网关数据面与中继）以及 OpenCode 2 运行时。

```bash
git clone https://github.com/yee94/yuri.git
cd yuri
bun install
bun run --cwd packages/nsh desktop:dev
```

- **原生桌面端（macOS / Windows）**：`bun run --cwd packages/nsh desktop:dev`
- **原生 iOS 模拟器**：`bun run --cwd packages/nsh ios:dev`
- **本地网关服务**：`bun run dev:web:server`

仓库结构：
- `packages/nsh` — 跨平台原生客户端（iOS UIKit/Swift、Android 与 `packages/nsh/desktop` Rust 桌面宿主）
- `packages/gateway` & `packages/gateway-native` — Effect v4 + Bun 后端网关与 Rust 原生数据面引擎（E2EE 隧道编解码、高速文件扫描与只读 Git 快照）
- `packages/relay-native` — Rust 原生 Layer 1 私有中继与 APNs 推送中继（原生二进制及 Cloudflare Workers WASM）
- `packages/ui` — 面向原生端复用的纯领域逻辑、主题与多语言字典
- `packages/web` — `@yuriai/web` CLI、自包含 Linux 便携包与 `dist-gateway` 分发入口
- `site/` & `packages/docs` — 官网与双语使用手册

[贡献指南](CONTRIBUTING.md) · [反馈问题](https://github.com/yee94/yuri/issues) · [版本发布](https://github.com/yee94/yuri/releases)

## 致谢

感谢 [OpenChamber](https://github.com/openchamber/openchamber) 与 [OpenCode](https://opencode.ai) 提供的开源基础。

[Elastic License 2.0 (ELv2)](LICENSE)，原有版权与许可声明保留于 [NOTICE](NOTICE)。
