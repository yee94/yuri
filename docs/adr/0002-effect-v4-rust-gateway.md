---
status: accepted
---

# Yuri vNext 后端网关：Effect v4 + Rust 原生引擎 + Built-in OpenCode 2

## 背景与动机

原有 Yuri 后端（`packages/web/server/`，约 11.3 万行纯 ESM JS、402 个生产文件、321 个测试文件）基于 Node.js 24 + Express 5 + `better-sqlite3` + `node-pty` + `sherpa-onnx-node` 构建，且通过外部子进程挂载独立的 OpenCode Server。该架构在面向 NSH 原生客户端（macOS/Windows/iOS/Android）及未来多 Agent Runtime 演进时暴露出四个结构性问题：

1. **运行时撕裂与原生 ABI 负担**：OpenCode 2 稳定版运行在 Bun + Effect v4，而 Yuri 后端绑死 Node.js 24 与多个 C++ N-API 插件（`better-sqlite3`、`node-pty`、`sherpa-onnx-node`），跨 Electron/Node/Bun 反复触发原生模块重编。
2. **耦合单一外部 OpenCode Server**：外部挂载 `opencode serve` 带来额外进程、端口协商、健康轮询、HTTP loopback 跳转与版本漂移，也不利于未来切换或并存其他 Agent Runtime（ACP / Codex / Claude Code / 未来新引擎）。
3. **无类型 JS 与手工依赖拼装**：组合根单文件 2,234 行，缺少编译期依赖图与 Schema 校验，难以与 OpenCode 2 的 Effect v4 插件生态同构。
4. **高频数据面瓶颈**：中继 E2EE 加解密与隧道帧编解码、大仓文件扫描/内容检索、高频 Git 状态快照在 JS 单线程事件循环上存在明显 CPU 与 GC 抖动。

## 架构决策

### 1. 完整保留全部后端业务能力，彻底移除旧 Node.js `.js` 后端
- **100% 行为等价覆盖**：保留现有全部 8 大域、46 个子模块的外部契约、路由顺序、状态机不变量与测试基线（`Expect`）。
- **核心助手连接能力必留**：企业微信（`@wecom/aibot-node-sdk`）、个人微信扫码渠道（`weixin`）、飞书（`@larksuite/channel`）、钉钉（`dingtalk-stream`）属于 Yuri 助手的核心必要能力，完整保留为 Effect v4 `ChannelAdapter` 服务，持久化 outbox/去重/租约由网关 SQLite 统一承接。
- **彻底去除 Node.js Express 后端**：新后端（`@yuriai/gateway`）为 100% 严格 TypeScript，直接运行于 **Bun 原生运行时**（`Bun.serve` + `bun:sqlite` + `bun:ffi` + 原生 WebSocket），不依赖 `express`、`http-proxy-middleware`、`ws`、`better-sqlite3`、`node-pty`、`sherpa-onnx-node`；SQLite 通过 `#sqlite` 适配层同时兼容 `bun:sqlite`（主运行时）与 `node:sqlite`（Vitest/双运行时测试）。

### 2. Effect v4 全栈同构与多 Agent Runtime 租户模型
- **与 OpenCode 2 同构**：全面采用 **Effect v4**（`Context.Service`、`Layer`、`Effect.fn`、`Schema`、`Stream`、`Queue`、`PubSub`、`Scope`、`Schedule`、`effect/http`、`effect/http-api`）。
- **RuntimeInstance 租户槽位 + 窄 Driver + 能力矩阵**：
  - 每个 Agent Runtime 以独立 `RuntimeInstance`（`id`, `driverKind`, `scope`, `capabilities`）挂载，由 `RuntimeSupervisor` 统一管理租约、空闲 TTL 回收与隔离；
  - 编排层与客户端**永远只读声明式 `capabilities` 矩阵，不写死 provider 名称**；
  - 通用对话/审批/事件流走规范契约（`CanonicalEvent` 单调 `seq` + SQLite WAL + 100ms 合并 + `BASIC/FULL` View + 持久 `RuntimeRequest`）；
  - 通过 `/api/instances/:instanceId/ext/*`（及默认实例透传路由）为 OpenCode 等引擎保留受控扩展直通槽。

### 3. OpenCode 2 独立后台服务（默认）与内置模式并存
- **默认采用官方独立后台服务（`opencodeMode: 'shared-service'`，`opencode:shared`）**：Gateway 启动时通过 `@opencode/client/service` 的 `Service.ensure()` 自动发现或拉起 detached `opencode serve --service`（注册文件默认 `~/.local/state/opencode/service.json`，0600 权限，本机 loopback 校验，可信提供 `guiPlugins: true`），并将上游 `/api/event` SSE 实时桥接到 Gateway 的 `CanonicalEventBus`。**Yuri 客户端（NSH Desktop / Web / Gateway）退出或重启时只断开连接和事件订阅，绝不停止或杀死独立 OpenCode 进程**，确保进行中的 Agent Turn、子 Agent 与终端会话不受 Yuri 启停影响，并与本机 CLI/TUI 共享同一份 `opencode.db`、配置与授权。
- **保留 Built-in 进程内模式（`opencodeMode: 'builtin'` / `YURI_OPENCODE_MODE=builtin` / `YURI_OPENCODE_SHARED_SERVICE=0`）**：测试运行时及显式指定 `bootstrap` / `bundleModule` / `turnExecutor` 的嵌入场景继续通过 `OpenCodeBuiltinDriver` 运行在 Gateway 进程内；通过 `LayerNode.Replacements` 显式关闭 OpenCode 原生 `Automation` 调度器。
- 远端 Host（SSH/Relay）与第三方 ACP Agent 复用同一 `AgentRuntimeDriver` 契约，各自隔离。

### 4. OpenCode 插件兼容、GUI 插件降级与 Yuri 原生插件扩展
- **OpenCode 插件与 GUI 插件兼容**：
  - 完整保留渲染期 `GET /api/plugin/gui?id=...` 的 `X-Yuri-Gui-Revision`、`X-Yuri-Gui-Code: cached`、`Cache-Control: private, no-store`、可信来源校验（内置 OpenCode 天然可信）与 Relay 透传，以及配置期 `/api/config/plugins*`。
  - **三层静默降级方案（含企业微信 Skill 等 GUI 插件）**：
    - **L0（完整渲染）**：客户端支持 WebView / NSH `gui_plugin_server` 且目标 Runtime 声明 `capabilities.guiPlugins = true` 时正常下发并渲染 GUI bundle。
    - **L1（能力降级）**：当客户端不支持 GUI 渲染或目标 Runtime 不支持 GUI 插件时，`/api/plugin/gui` 返回结构化降级响应（不崩溃、不弹错误横幅，遵循静默降级约束），而 Skill 自身的 Agent 工具调用、指令注入与助手渠道管线继续完整工作。
    - **L2（Yuri 原生扩展槽）**：`YuriPluginHost` 采用与 OpenCode 2 同构的 Effect v4 `peerDependency` 单例共享机制，允许未来 Yuri 插件直接注册路由、工具、渠道适配器与 Runtime Driver。

### 5. Rust 原生高 ROI 引擎（`packages/gateway-native`）
按「性能收益 × 内存收益 × 跨平台收益 / 维护复杂度」将系统分为三层：
- **Tier 1 — Rust 实现（`packages/gateway-native`，双形态：`libyuri_gateway_native.dylib` 供 `bun:ffi` 零开销直调 + 独立 CLI/Sidecar）**：
  1. **Relay E2EE 加密与隧道帧编解码**（P-256 ECDH + HKDF-SHA256 + AES-256-GCM + L3 二进制帧 + gzip，与 `packages/ui/src/lib/relay` 逐字节兼容）；
  2. **大仓文件系统扫描、忽略规则过滤、内容检索、二进制探测与 256KiB 文件指纹**；
  3. **高频只读 Git 状态快照、diff 摘要、分支与 worktree 枚举**。
- **Tier 2 — 由 NSH 宿主或内置运行时承担（不重复造轮子）**：
  - 本地终端 PTY（NSH Desktop Rust `portable-pty` / 远程透传 Runtime PTY）；
  - 本地语音识别与合成（NSH Desktop Rust `voice.rs` / 移动端原生 Speech，网关保留云端 TTS/STT 路由与接口契约）；
  - SQLite 引擎（`bun:sqlite` / `node:sqlite` 原生内置 C 引擎 + FTS5 + WAL）。
- **Tier 3 — Effect v4 TypeScript 承担**：
  - HTTP/SSE/WS 路由编排、Effect Layer/Scope 生命周期、多 Runtime 调度、助手循环、企微/微信/飞书/钉钉渠道、消息队列、定时任务、配置与鉴权、插件宿主。

## 取舍与风险控制

- **不改变既有客户端线协议**：路由注册顺序（全部 Yuri 路由先于通用 Runtime 代理）、SSE/WS 白名单、E2EE 字节布局、`X-Yuri-Gui-Revision`、远端目标 fail-closed 不回退本地、失败不伪装为空成功等不变量作为硬验收红线。
- **不引入新的 C++ Node-API 编译链**：Rust 原生层通过纯 Rust crate + C-ABI `cdylib` 输出，避免 `node-gyp` 与 Electron/Node ABI 绑定。
- 详细需求、用户故事、测试接缝与全量能力映射见 [Yuri Backend Gateway Spec](../specs/yuri-backend-gateway.md)。
