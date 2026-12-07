# Yuri Native Relay (`@yuriai/relay-native`) Specification

> Status: `active`
> Authoritative ADR: [ADR-0003: Rust 原生高性能 Relay 引擎](../adr/0003-rust-native-relay.md)
> Baseline Contract: [packages/relay-server/DOCUMENTATION.md](../../packages/relay-server/DOCUMENTATION.md)

---

## 1. 目标与边界

新建独立包 `packages/relay-native`（`@yuriai/relay-native`），使用 Rust 原生平替现有 Node.js Relay（Layer 1 Private Relay + APNs Push Relay），达成四个目标：
1. **接口 100% 一致**：所有线协议、关闭码、控制帧、HTTP 路由、CLI 参数、环境变量与 SQLite schema 与 `packages/relay-server` 完全等价，客户端与 Yuri Host 零改动直连。
2. **多端独立部署**：同时原生支持 **Cloudflare Workers**、**独立 Docker（linux/amd64 + linux/arm64）**、**Linux systemd**、**macOS / Windows 单二进制**。
3. **独立 Release 体系**：提供 `relay-native/v*` 独立发布工作流（含原生多平台静态二进制 + SHA256SUMS、多架构 Docker 镜像、Cloudflare Workers WASM bundle、stable/beta prerelease 隔离、`YURI_RELEASE_IDENTITIES_VERIFIED` 守卫）。
4. **可复现 Benchmark**：提供与旧 Node.js `packages/relay-server` 的同环境 Head-to-Head 基准压测与实测报告（`packages/relay-native/BENCHMARK.md`）。

---

## 2. 目录与模块划分（防冲突边界）

```text
packages/relay-native/
├── Cargo.toml                     # Rust workspace (edition 2024)
├── package.json                   # @yuriai/relay-native scripts & metadata
├── vitest.config.ts               # Vitest project config
├── wrangler.jsonc                 # Cloudflare Workers config (YuriRelay DO, no nodejs_compat)
├── Dockerfile                     # Multi-stage static musl -> distroless/static:nonroot
├── docker-compose.yml             # Standalone Layer 1 (+ optional combined push)
├── docker-compose.push.yml        # Standalone Push Relay compose
├── README.md                      # Quickstart & multi-platform deployment guide
├── DOCUMENTATION.md               # Architecture, wire invariants, ops & release contract
├── BENCHMARK.md                   # Reproducible benchmark report (generated after run)
├── crates/
│   ├── relay-core/                # [Owned by Core Agent] Sans-I/O protocol/auth/guard/router/push-schema
│   ├── relay-server/              # [Owned by Server Agent] Native binaries: yuri-relay & yuri-push-relay
│   └── relay-wasm/                # [Owned by Worker Agent] Pure C-ABI wasm32-unknown-unknown core wrapper
├── worker/                        # [Owned by Worker Agent] Thin TS Durable Object + WASM loader
├── deploy/                        # [Owned by Deploy Agent] systemd, launchd, install.sh
├── tests/                         # [Owned by Test/Bench Agent] Black-box parity & Worker WASM Vitest suite
└── bench/                         # [Owned by Test/Bench Agent] Node.js vs Rust/WASM benchmark harness
```

---

## 3. 核心契约（所有模块必须严格遵守）

### 3.1 Layer 1 WebSocket 协议与关闭码
- 默认路径：`/ws`（可由 `--path` / `YURI_RELAY_SERVER_PATH` / `YURI_RELAY_PATH` 配置，必须以 `/` 开头，不能以 `//` 开头、不能含 `?` 或 `#`）。
- Query 校验：
  - URL 总字节数 `<= maxUrlBytes`（默认 4096）；单参数值字节数 `<= maxFieldBytes`（默认 512）；
  - `v` 必须为 `"1"`；禁止重复 key；禁止未知 key；
  - `role` 白名单及必填参数：
    - `client`：允许 `{v, role, serverId, grant}`，必填 `{v, role, serverId}`（`grant` 可选）；
    - `host-control`：允许并必填 `{v, role, serverId, ts, sig, pk}`；
    - `host-data`：允许并必填 `{v, role, serverId, connectionId, ts, sig, pk}`；
  - `serverId`：严格 base64url（正则 `^[A-Za-z0-9_-]+$`），解码后必须恰为 32 字节且重编码一致；
  - `connectionId`：严格 base64url，解码后必须恰为 16 字节且重编码一致。
- Host 鉴权（`host-control` / `host-data`）：
  - `ts`：匹配 `^(0|[1-9][0-9]{0,15})$`，整数且 `|now_ms - ts| <= timestampSkewMs`（默认 60_000ms）；
  - `sig`：严格 base64url，解码恰为 64 字节（IEEE-P1363 `r || s`）；
  - `pk`：严格 base64url，解码 UTF-8 必须**逐字节等于** `{"crv":"P-256","kty":"EC","x":"<43-char-b64url>","y":"<43-char-b64url>"}`（`x`/`y` 各解码为 32 字节且严格圆通）；
  - `SHA-256(canonical_jwk_utf8)` base64url 必须等于 `serverId`；
  - 签名消息：`"{ts}.{serverId}.{role}.{connectionId_or_empty}"`，使用 P-256 ECDSA + SHA-256（IEEE-P1363）验证；
  - 防重放键：`"{serverId}.{role}.{connectionId_or_empty}.{ts}"`，有效期 `replayMs`（默认 120_000ms，强制 `replayMs >= 2 * timestampSkewMs`），表上限 `maxReplayEntries`（默认 10_000）。
- 关闭码（逐码一致）：
  - `4001` (`replaced`): 活跃 control 被新 control 替换（连带关闭旧 control 与其所有 clients）；
  - `4002` (`duplicate`): `host-data` 目标 host/client 不存在或已绑定 data；
  - `4003` (`stuck`): `host-control` 心跳超时；
  - `4008` (`unavailable`): `client` 连接时对应 `serverId` 不在线；
  - `4010` (`auth`): 验签、时间戳、JWK 或防重放失败；
  - `4029` (`limit`): 触发准入限流、连接/Host/Client/Pending 数量上限、单帧/单连接/全局队列上限、pending 超时或发送失败；
  - `1008` (`malformed`): 路径、query 参数或格式非法；
  - `1012` (`away`): 服务关闭、control 关闭、grace 过期、host-data 关闭或非 control 心跳超时；
  - `1000` (`normal`): client 正常关闭转发给对端 data。
- 控制帧（Text JSON，仅发往 `host-control`）：
  - `{"type":"sync","connectionIds":[...]}`（control 连接成功时立即发送）
  - `{"type":"connected","connectionId":"..."}`（client 连接后分配 16B base64url `connectionId`）
  - `{"type":"disconnected","connectionId":"..."}`（client/pair 移除且 `notify=true` 时）
- 31 项 `Limits` 默认值与约束与 `packages/relay-server/src/core.js` `DEFAULT_RELAY_LIMITS` 100% 相同：
  - `maxUrlBytes=4096`, `maxFieldBytes=512`, `maxHosts=256`, `maxSockets=2048`, `maxConnections=1000`, `maxClientsPerHost=100`, `maxClientsPerIp=30`, `maxPendingClients=30`, `pendingMs=15000`, `maxRawSockets=4096`, `maxRawSocketsPerIp=128`, `graceMs=30000`, `timestampSkewMs=60000`, `replayMs=120000`, `maxReplayEntries=10000`, `maxFrameBytes=131072`, `maxQueuedBytesPerConnection=2097152`, `maxGlobalQueuedBytes=33554432`, `maxBufferedAmount=2097152`, `maxControlQueueEntries=256`, `maxControlQueuedBytes=2097152`, `pumpRetryMs=25`, `heartbeatMs=30000`, `handshakeMs=10000`, `closeDeadlineMs=5000`, `admissionWindowMs=60000`, `maxAdmissionsPerIp=120`, `maxHostControlAdmissionsPerIp=30`, `maxHostControlAdmissionsPerServer=12`, `maxAdmissionEntries=10000`, `idAttempts=4`。

### 3.2 `relay-core` 对外 Rust API 契约（供 `relay-server` 与 `relay-wasm` 共用）
`crates/relay-core` 暴露以下无 I/O 类型：
- `Limits`（`Serialize`/`Deserialize`，含 `Default`、`validate()`、`apply_json_overrides()`）
- `CloseCode`（`u16` 枚举 + 默认 reason）
- `Role`（`Client`, `HostControl`, `HostData`）
- `ParsedRequest`（`role`, `server_id`, `connection_id`, `ts`, `sig`, `pk`）
- `SocketId(pub u64)`、`TimerId` / `TimerKind`（`Grace { server_id, epoch }`, `Pending { server_id, connection_id }`）
- `ControlMessage`（`Sync`, `Connected`, `Disconnected`）
- `Action`（由状态机返回给宿主运行时执行）：
  - `CloseSocket { socket_id, code, reason }`
  - `SendControl { socket_id, json: String }`
  - `ForwardFrame { target_socket_id, payload: Vec<u8>, binary: bool }`（或仅路由元数据 `RouteDecision` 供零拷贝路径直接使用！）
  - `SetSourcePaused { socket_id, paused: bool }`
  - `ScheduleTimer { deadline_ms: u64, kind: TimerKind }`
  - `CancelTimer { kind: TimerKind }`
- `RelayEngine`（纯同步状态机，全部方法显式接收 `now_ms: u64`）：
  - `admit_connection(request_url, ip, now_ms) -> Result<ParsedRequest, CloseCode>`
  - `accept_socket(socket_id, parsed, ip, now_ms, random_id_bytes: &mut dyn FnMut() -> [u8; 16]) -> Vec<Action>`
  - `on_frame_meta(socket_id, payload_len, now_ms) -> FrameRouteOutcome`（零拷贝核心！返回 `Forward { target_socket_id, pause_source: Option<bool>, queued_before_attach: bool }` 或 `Reject(Vec<Action>)`）
  - `on_frame_flushed(socket_id, direction, payload_len) -> Vec<Action>`（扣减字节计数并在低于 `pauseLow` 时解除背压）
  - `on_socket_closed(socket_id, now_ms) -> Vec<Action>`
  - `on_timer_fired(kind, now_ms) -> Vec<Action>`
  - `next_deadline_ms() -> Option<u64>`（供原生 tokio sleep 与 CF DO `alarm()` 使用）
  - `poll_expired_timers(now_ms) -> Vec<Action>`
  - `dispose() -> Vec<Action>`
  - `snapshot() -> EngineSnapshot`
  - **Hibernation 支持**：`export_socket_attachment(socket_id) -> Option<SocketAttachment>` 与 `restore_from_attachments(attachments, now_ms)`。
- `push` 模块（纯校验与签名）：
  - `parse_public_jwk`, `canonical_jwk_string`, `derive_server_id`, `verify_p1363`
  - `validate_register_body`, `validate_live_activity_register_body`, `validate_send_body`, `validate_live_activity_body`
  - `register_sign_message`, `unregister_live_activity_sign_message`, `send_sign_message`, `live_activity_sign_message`
  - `build_apns_payload`, `build_live_activity_payload`
  - `PushLimits`, `SlidingWindowLimiter`, `ReplayGuard`

### 3.3 `relay-wasm` C-ABI 契约（零 `wasm-bindgen` 依赖，直接 `cargo build --target wasm32-unknown-unknown --release`）
通过极简 JSON-over-linear-memory 协议实现 `worker/` TS 与 `relay_wasm.wasm` 的稳定互操作：
- 导出函数：
  - `alloc(len: usize) -> *mut u8`
  - `dealloc(ptr: *mut u8, len: usize)`
  - `relay_create(cfg_ptr: *const u8, cfg_len: usize) -> u32`（返回 engine handle，0 表示配置非法）
  - `relay_destroy(handle: u32)`
  - `relay_call(handle: u32, req_ptr: *const u8, req_len: usize) -> u64`（打包返回 `(res_ptr << 32) | res_len`，每次调用执行一个控制面命令并返回 JSON 动作列表）
  - `relay_last_error_len() -> usize` / `relay_last_error_ptr() -> *const u8`
- **关键零拷贝原则**：WebSocket 帧的 `ArrayBuffer`/文本内容**永远不传入 WASM**！热路径只向 `relay_call` 传 `{"op":"frame_meta","socketId":N,"bytes":LEN,"nowMs":T}`（或若在 `host-data` 尚未 attach 时在 TS 侧缓存原始帧，等 `attach` 动作返回后按顺序 flush），从而在 Workers V8 内实现真正的零拷贝帧转发。

### 3.4 HTTP & CLI 契约（原生 `yuri-relay` & `yuri-push-relay`）
- `yuri-relay`:
  - 参数：`--host`, `--port`, `--path`, `--public-url`, `--trust-proxy`, `--no-trust-proxy`, `--json`, `--quiet`/`-q`, `--help`/`-h`, `--version`/`-v`, `--healthcheck`（新增运维探针子命令，向本地 `/healthz` 发请求并按退出码返回 0/1）。
  - 环境变量：全部 `YURI_RELAY_SERVER_*`（含 `HOST`, `PORT`, `PATH`, `PUBLIC_URL`, `TRUST_PROXY` 及 31 项限额变量）。
  - Combined Push 自动挂载：当存在任意非空 `YURI_PUSH_RELAY_APNS_*` 环境变量时，在同一 HTTP 监听器上自动挂载 `/v1/push/*`。
  - 健康检查：`GET`/`HEAD` `/healthz`（200 `{"status":"ok"}`）、`/readyz`（listening 后 200 `{"status":"ok"}`），所有响应带 `cache-control: no-store`。
- `yuri-push-relay`:
  - 参数：`--host`, `--port`, `--trust-proxy`, `--no-trust-proxy`, `--json`, `--quiet`/`-q`, `--help`/`-h`, `--version`/`-v`, `--healthcheck`。
  - 环境变量：全部 `YURI_PUSH_RELAY_*`（含 `HOST`, `PORT`, `TRUST_PROXY`, `DATABASE_PATH`, `TIMESTAMP_SKEW_MS`, `REPLAY_MS`, `MAX_REPLAY_ENTRIES`, `REGISTER_LIMIT_PER_MINUTE`, `SEND_LIMIT_PER_MINUTE`, `SERVER_SEND_LIMIT_PER_MINUTE`, `MAX_TOKENS`, `MAX_IN_FLIGHT`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_BUNDLE_ID`, `APNS_P8`, `APNS_P8_PATH`, `APNS_APPS_JSON`，以及测试用可选 `YURI_PUSH_RELAY_APNS_ENDPOINT_OVERRIDE` 用于黑盒 mock APNs 测试）。
  - 5 个 POST 路由：`/v1/push/register-token`, `/v1/push/register-live-activity-token`, `/v1/push/unregister-live-activity-token`, `/v1/push/send`, `/v1/push/live-activity`；全部错误码（400/401/404/409/413/429/500/503）与 JSON 结构与 `packages/relay-server/src/push/handler.js` 逐项一致。

### 3.5 Release 契约
- 新增独立工作流：`.github/workflows/relay-native-release.yml` 与 `.github/workflows/relay-native-docker.yml`。
- Tag 命名空间：`relay-native/vX.Y.Z`（stable）与 `relay-native/vX.Y.Z-beta.N`（prerelease）。
- 强制包含 `YURI_RELEASE_IDENTITIES_VERIFIED == "true"` 门禁，禁止硬编码任何个人域名、机器路径或私仓命名空间。
- 发布产物矩阵：
  1. 原生静态二进制（GitHub Release 附件 + `SHA256SUMS.txt`）：`linux-x86_64-musl`, `linux-aarch64-musl`, `darwin-arm64`, `darwin-x86_64`, `windows-x86_64`（打包 `yuri-relay` + `yuri-push-relay`）。
  2. 多架构 Docker 镜像（`linux/amd64` + `linux/arm64`），支持 `version` + `latest`（仅非 prerelease 推 `latest`）。
  3. Cloudflare Workers WASM bundle 产物（`relay-native-worker-vX.Y.Z.tar.gz`，含编译好的 `relay_wasm.wasm` + `worker/` + `wrangler.jsonc`），支持可选 `wrangler deploy`。

---

## 4. 验收与 Benchmark 基准

1. `cargo test --workspace`（`packages/relay-native`）全绿。
2. `cargo build --release --workspace` 与 `cargo build -p yuri-relay-wasm --target wasm32-unknown-unknown --release` 成功。
3. `bunx vitest run --project @yuriai/relay-native` 黑盒契约测试（Native Layer 1 + Push + Workers WASM 普通模式 & Hibernation 模式）全绿。
4. `node packages/relay-native/bench/benchmark.mjs` 输出真实同环境压测数据（Node.js vs Rust 原生 & JS Core vs Rust WASM Core），写入 `packages/relay-native/BENCHMARK.md`。
5. `node scripts/check-repository-neutrality.mjs` 与 `node scripts/audit-legacy-brand.mjs` 通过，且 `oracle`（Gemini 4 Neon）对抗审查闭环。
