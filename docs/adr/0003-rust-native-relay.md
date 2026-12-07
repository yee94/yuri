---
status: accepted
---

# ADR-0003: Rust 原生高性能 Relay 引擎（Docker + Cloudflare Workers + 多端独立发布）

## 背景与动机

Yuri 的 Layer 1 Private Relay 与 APNs Push Relay（`packages/relay-server`）目前基于纯 ESM Node.js 24 + `ws` + `node:sqlite` + `node:http2` 实现，并通过 `nodejs_compat` 在 Cloudflare Workers 上复用 `core.js`。随着 `yuri-backend-gateway` 分支确立「Effect v4 + Bun + Rust 原生数据面」路线，现有 Node.js Relay 暴露出三个结构性问题：

1. **镜像与运行时负担重**：Docker 镜像依赖 `node:24-bookworm-slim`（约 220MB），且由于 Combined 模式的 Push 使用 `node:sqlite`，无法通过 `bun build --compile` 打成单二进制。
2. **高频数据面转发开销与 GC 抖动**：Node.js + `ws` 在高并发隧道下每帧都需经 JS 堆拷贝、对象封装与事件循环轮询，空闲 RSS 约 45–65MB，高负载尾延迟易受 V8 GC 影响。
3. **Workers 侧依赖重且无原生休眠路径**：Workers 需开启 `nodejs_compat` 引入 `node:crypto`/`node:buffer`/`node:events` polyfill，且缺乏结构化的连接元数据建模以支持未来的 Durable Object WebSocket Hibernation。

## 架构决策

### 1. 新建独立包 `packages/relay-native`，以 Rust 作为统一核心语言
- 复用仓库已有的 Rust 2024 工具链与加密生态（`p256`、`sha2`、`base64`、`serde`），不引入 Go/Zig 等额外编译链。
- 保留 `packages/relay-server` 不破坏现有回归，新包 `@yuriai/relay-native` 作为**接口 100% 一致的无缝平替升级**，具备独立发布（多端静态二进制 + 多架构 Docker + Cloudflare Workers WASM bundle）与独立部署能力。

### 2. Sans-I/O 分层：一套 `relay-core`，双运行时极致交付
- **`crates/relay-core`（纯 Rust，无 OS/网络 I/O）**：
  - 统一实现 Layer 1 协议解析、P-256 JWK/IEEE-P1363 验签、滑动窗口准入限流、防重放表、Host/Client/Data 配对路由与 epoch/grace/pending 状态机、背压水位与全局字节配额核算，以及 Push Relay 的请求体校验、签名串构造与 APNs payload 构造。
  - 同时编译到原生目标与 `wasm32-unknown-unknown`。
- **目标 A：`crates/relay-server`（Docker / Linux / macOS / Windows 原生静态二进制）**：
  - 产出 `yuri-relay`（支持 Layer 1 + 按环境变量自动挂载 Combined Push）与 `yuri-push-relay`（独立 APNs Push 进程）。
  - 网络层基于 `tokio` + `hyper` + `tokio-tungstenite`，数据面采用 `bytes::Bytes` 零拷贝透传 + 按字节预算有界通道驱动真实内核 TCP 背压。
  - Push 存储采用 `rusqlite`（`bundled` 静态内嵌 SQLite + WAL，表结构与现有 `push-relay.sqlite` 100% 兼容）；APNs 采用 `p256` ES256 JWT + `reqwest`/`hyper` HTTP/2 多路复用长连接池（`rustls`）。
  - Docker 镜像采用多阶段 musl 静态编译 + `distroless/static:nonroot`（内建 `--healthcheck` 探针），彻底去除 Node.js 24 运行时。
- **目标 B：`crates/relay-wasm` + `worker/`（Cloudflare Workers Durable Object）**：
  - 采用 **Rust WASM 控制面 + 薄 TypeScript 数据面零拷贝透传**（路线 B2）：
    - 所有协议解析、P-256 验签、防重放、限流、Host/Client 路由表、epoch/grace/pending 状态机与字节配额预算均在零外部工具链依赖的纯 `relay_wasm.wasm` 中运行；
    - 热路径帧转发在 Durable Object V8 内直接 `peerWs.send(data)`，消除每帧跨 JS↔WASM 的 `ArrayBuffer` 双重拷贝，并彻底移除 `nodejs_compat` 依赖；
    - 保持单 DO `YuriRelay`（`relay-v1`）与现有 `wrangler.jsonc` migration 兼容，同时通过环境变量开关可选启用 WebSocket Hibernation（`acceptWebSocket` + `serializeAttachment` + `alarm`）。
  - 延续既有安全边界：APNs Push 不迁入 Cloudflare Workers，Workers 不持有 Apple `.p8` 私钥。

### 3. 接口一致性红线与验收标准
- **接口 100% 对齐**：全部 CLI 参数、31 项 `YURI_RELAY_SERVER_*`、14 项 `YURI_PUSH_RELAY_*`、WebSocket 关闭码（`4001/4002/4003/4008/4010/4029/1008/1012`）、控制帧 JSON（`sync`/`connected`/`disconnected`）、5 个 `/v1/push/*` HTTP 接口与响应体、`/healthz` & `/readyz` 均与旧版逐项等价。
- **对抗审查与同环境 Benchmark**：完成实现后，由 `oracle`（Gemini 4 Neon）执行对抗式架构与安全审查，并在同一机器跑通旧 Node.js vs 新 Rust 原生 / WASM 的 Head-to-Head Benchmark。
- 详细接口契约与测试接缝见 [Yuri Native Relay Specification](../specs/yuri-relay-native.md)。
