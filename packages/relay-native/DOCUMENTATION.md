# Yuri Native Relay Architecture & Operations Documentation

`packages/relay-native`（`@yuriai/relay-native`）是 Yuri Layer 1 Private Relay 与 APNs Push Relay 的 Rust 原生实现，定位为 [`packages/relay-server`](../relay-server/DOCUMENTATION.md) 的 **100% 契约等价平替引擎**。

权威架构决策与规格基线见：
- [ADR-0003: Rust 原生高性能 Relay 引擎](../../docs/adr/0003-rust-native-relay.md)
- [Yuri Native Relay Specification](../../docs/specs/yuri-relay-native.md)

---

## 1. 架构与模块所有权

包内采用 **Sans-I/O 单内核 + 双运行时交付** 架构，保证原生服务与 Cloudflare Workers 共享同一份协议解析、密码学验签、限流与配对状态机：

```text
                       ┌───────────────────────────────────────┐
                       │      crates/relay-core (Sans-I/O)     │
                       │  Protocol parser · P-256 ECDSA verify │
                       │  Replay/Admission guards · State FSM  │
                       │  Backpressure budgets · Push schema   │
                       └───────────┬───────────────┬───────────┘
                                   │               │
             ┌─────────────────────▼───┐       ┌───▼──────────────────────────┐
             │  crates/relay-server    │       │  crates/relay-wasm (cdylib)  │
             │  (Native Rust binaries) │       │  Pure C-ABI wasm32-unknown   │
             │  tokio + hyper + rustls │       │  Zero wasm-bindgen / Node    │
             │  rusqlite (bundled WAL) │       └──────────────┬───────────────┘
             │                         │                      │ JSON control ops
             │  • yuri-relay           │       ┌──────────────▼───────────────┐
             │  • yuri-push-relay      │       │  worker/ (TypeScript DO)     │
             └─────────────────────────┘       │  YuriRelay Durable Object    │
                                               │  Zero-copy peerWs.send(data) │
                                               └──────────────────────────────┘
```

| 模块 | 所有权 | 运行时特征 |
| --- | --- | --- |
| `crates/relay-core` | 纯 Rust 状态机与协议库，无 OS/网络 I/O | 显式注入 `now_ms` 与随机 ID 生成器；同时编译至原生目标与 `wasm32-unknown-unknown` |
| `crates/relay-server` | 原生可执行文件 `yuri-relay` 与 `yuri-push-relay` | `tokio` + `hyper` + `tokio-tungstenite`；`bytes::Bytes` 零拷贝转发与按字节预算有界通道驱动内核 TCP 背压；`rusqlite` bundled SQLite (WAL) + `rustls` HTTP/2 APNs |
| `crates/relay-wasm` | 面向 Workers 的纯 C-ABI WASM 封装 | 直接 `cargo build --target wasm32-unknown-unknown --release`，不引入 `wasm-bindgen` 或 `nodejs_compat` |
| `worker/` | 薄 TypeScript Cloudflare Workers Durable Object | 单命名对象 `YuriRelay`（`relay-v1`）；热路径仅传 `frame_meta`（长度与 socket ID）给 WASM，原始 `ArrayBuffer`/文本帧不跨越 JS↔WASM 边界，直接 `peerWs.send(data)` |
| `deploy/` & Docker | 多端独立部署资产 | `Dockerfile`、`docker-compose*.yml`、`wrangler.jsonc`、`systemd`、`launchd`、`install.sh` |

### 原生与 Workers 运行时差异（显式边界）

| 能力 | Native (`yuri-relay` / Docker) | Cloudflare Workers (`wrangler.jsonc`) |
| --- | --- | --- |
| 协议、P-256 验签、防重放、关闭码、控制帧 | 完全一致（共享 `relay-core`） | 完全一致（共享 `relay-core`） |
| 数据面零拷贝 | `bytes::Bytes` 零拷贝透传 | V8 内直接 `peerWs.send(data)`，不拷贝进 WASM 线性内存 |
| 背压机制 | 按字节有界通道暂停读端，触发真实内核 TCP 背压 | 平台无 TCP pause/resume；按 `relay-core` 队列字节配额保护，但无法限制 Cloudflare 平台内部出站缓冲 |
| 原始 TCP 准入与心跳 | 进程自管 raw socket 上限、握手超时与 ping/pong 心跳 | Cloudflare 边缘接管 TCP 准入与 ping/pong；单帧在完整接收后按 `maxFrameBytes` 校验 |
| 客户端 IP 来源 | TCP 对端 IP；`TRUST_PROXY=true` 时信任单一替换后的 `X-Forwarded-For` | 仅信任 Cloudflare 边缘注入的 `CF-Connecting-IP`，忽略入站 `X-Forwarded-For` |
| WebSocket Hibernation | N/A（常驻进程） | 默认关闭（`YURI_RELAY_HIBERNATION="false"`）；可设为 `"true"` 启用 `acceptWebSocket` + `serializeAttachment` + `alarm` |
| APNs Push Relay | 支持独立 `yuri-push-relay` 与单端口 Combined 模式 | **明确不包含 Push**；Workers 不持有 Apple `.p8` 私钥，需独立部署 Push 并配置 Host `YURI_PUSH_RELAY_URL` |

---

## 2. 与 `packages/relay-server` 的 100% 接口对照

### 2.1 Layer 1 WebSocket 路径与 Query 契约

- 默认路径：`/ws`（可通过 `--path`、`YURI_RELAY_SERVER_PATH` 或 Workers `YURI_RELAY_PATH` 覆盖；必须以 `/` 开头，禁止 `//` 开头、禁止 `?` 或 `#`）。
- 严格 Query 校验：URL 字节数 `<= maxUrlBytes`（4096），单字段字节数 `<= maxFieldBytes`（512），`v` 必须为 `"1"`，禁止重复键与未知键：
  - `role=client`：允许 `{v, role, serverId, grant}`，必填 `{v, role, serverId}`（`grant` 可选）。
  - `role=host-control`：允许并必填 `{v, role, serverId, ts, sig, pk}`。
  - `role=host-data`：允许并必填 `{v, role, serverId, connectionId, ts, sig, pk}`。
- 编码与签名约束：
  - `serverId`：严格 base64url（`^[A-Za-z0-9_-]+$`），解码恰为 32 字节且重编码一致。
  - `connectionId`：严格 base64url，解码恰为 16 字节且重编码一致。
  - `pk`：严格 base64url，解码 UTF-8 逐字节匹配规范 JWK `{"crv":"P-256","kty":"EC","x":"<43-char>","y":"<43-char>"}` 且 `base64url(SHA-256(pk_utf8)) == serverId`。
  - `sig`：严格 base64url，解码恰为 64 字节（IEEE-P1363 `r || s`），对 `"{ts}.{serverId}.{role}.{connectionId_or_empty}"` 验签。
  - 防重放键 `"{serverId}.{role}.{connectionId_or_empty}.{ts}"`，有效期 `replayMs >= 2 * timestampSkewMs`。

### 2.2 WebSocket 关闭码与控制帧

| 关闭码 | 默认 Reason | 触发条件 |
| --- | --- | --- |
| `4001` | `replaced` | 活跃 `host-control` 被新 control 替换（连带关闭旧 control 及其全部 clients） |
| `4002` | `duplicate` | `host-data` 目标 host/client 不存在或已绑定 data 连接 |
| `4003` | `stuck` | `host-control` 心跳超时 |
| `4008` | `unavailable` | `client` 请求的 `serverId` 不在线 |
| `4010` | `auth` | 时间戳越界、JWK 非法、P-256 验签失败或命中防重放表 |
| `4029` | `limit` | 准入限流、连接/Host/Client/Pending 上限、帧或队列字节超限、pending 超时或发送失败 |
| `1008` | `malformed` | 路径、Query 参数或编码格式非法 |
| `1012` | `away` | 服务优雅关闭、control 断开、grace 过期、host-data 关闭或非 control 心跳超时 |
| `1000` | `normal` | Client 正常关闭并转发给对端 `host-data` |

发往 `host-control` 的文本 JSON 控制帧保持完全一致：
- `{"type":"sync","connectionIds":[...]}`
- `{"type":"connected","connectionId":"..."}`
- `{"type":"disconnected","connectionId":"..."}`

### 2.3 HTTP 路由与 CLI 参数对照

- **健康探针（`yuri-relay` 与 `yuri-push-relay`）**：
  - `GET` / `HEAD /healthz` → `200 {"status":"ok"}`
  - `GET` / `HEAD /readyz` → 监听就绪后 `200 {"status":"ok"}`
  - 响应始终携带 `cache-control: no-store`，不暴露任何路由或租户元数据。
- **Push HTTP 路由（`yuri-push-relay` 及 Combined 模式 `yuri-relay`）**：
  - `POST /v1/push/register-token`
  - `POST /v1/push/register-live-activity-token`
  - `POST /v1/push/unregister-live-activity-token`
  - `POST /v1/push/send`
  - `POST /v1/push/live-activity`
  - 状态码（`400/401/404/409/413/429/500/503`）与 JSON 结构与 `packages/relay-server/src/push/handler.js` 逐项一致。
- **CLI 参数**：
  - `yuri-relay`：`--host`, `--port`, `--path`, `--public-url`, `--trust-proxy`, `--no-trust-proxy`, `--json`, `--quiet`/`-q`, `--help`/`-h`, `--version`/`-v`, `--healthcheck`
  - `yuri-push-relay`：`--host`, `--port`, `--trust-proxy`, `--no-trust-proxy`, `--json`, `--quiet`/`-q`, `--help`/`-h`, `--version`/`-v`, `--healthcheck`
  - 配置优先级：`CLI 参数 > 环境变量 > 默认值`。`--healthcheck` 为 Distroless/容器环境新增内建探针，向本机 `/healthz` 发起请求并按退出码返回 `0`/`1`。

### 2.4 Layer 1 环境变量全表（基础 + 31 项限额）

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `YURI_RELAY_SERVER_HOST` | `127.0.0.1` | 监听地址（Docker 镜像默认 `0.0.0.0`） |
| `YURI_RELAY_SERVER_PORT` | `8787` | 监听端口 |
| `YURI_RELAY_SERVER_PATH` | `/ws` | WebSocket 升级路径 |
| `YURI_RELAY_SERVER_PUBLIC_URL` | 未设置 | 启动输出公网 URL（`ws://` 或 `wss://`，路径须与 `PATH` 一致） |
| `YURI_RELAY_SERVER_TRUST_PROXY` | `false` | 信任单跳反代替换后的 `X-Forwarded-For` |
| `YURI_RELAY_SERVER_MAX_URL_BYTES` | `4096` | URL 最大字节数 |
| `YURI_RELAY_SERVER_MAX_FIELD_BYTES` | `512` | 单 Query 字段最大字节数 |
| `YURI_RELAY_SERVER_MAX_HOSTS` | `256` | 活跃 Host 路由上限 |
| `YURI_RELAY_SERVER_MAX_SOCKETS` | `2048` | 已升级 WebSocket 总数上限 |
| `YURI_RELAY_SERVER_MAX_CONNECTIONS` | `1000` | 全局 Client 连接数上限 |
| `YURI_RELAY_SERVER_MAX_CLIENTS_PER_HOST` | `100` | 单 Host 最大 Client 数 |
| `YURI_RELAY_SERVER_MAX_CLIENTS_PER_IP` | `30` | 单 Client IP 最大连接数 |
| `YURI_RELAY_SERVER_MAX_PENDING_CLIENTS` | `30` | 等待 `host-data` 配对的 Client 上限 |
| `YURI_RELAY_SERVER_PENDING_MS` | `15000` | 等待 `host-data` 配对超时（ms） |
| `YURI_RELAY_SERVER_MAX_RAW_SOCKETS` | `4096` | 升级前 TCP 连接总数上限 |
| `YURI_RELAY_SERVER_MAX_RAW_SOCKETS_PER_IP` | `128` | 单直连 TCP 对端 IP 连接上限（反代后按聚合并发调高） |
| `YURI_RELAY_SERVER_GRACE_MS` | `30000` | Host control 断开后的路由宽限期（ms） |
| `YURI_RELAY_SERVER_TIMESTAMP_SKEW_MS` | `60000` | Host 签名时间戳允许偏差（ms） |
| `YURI_RELAY_SERVER_REPLAY_MS` | `120000` | 防重放窗口（ms，须 `>= 2 * TIMESTAMP_SKEW_MS`） |
| `YURI_RELAY_SERVER_MAX_REPLAY_ENTRIES` | `10000` | 防重放表容量上限 |
| `YURI_RELAY_SERVER_MAX_FRAME_BYTES` | `131072` | 单转发帧最大字节数 |
| `YURI_RELAY_SERVER_MAX_QUEUED_BYTES_PER_CONNECTION` | `2097152` | 单隧道队列字节上限（半水位触发背压暂停） |
| `YURI_RELAY_SERVER_MAX_GLOBAL_QUEUED_BYTES` | `33554432` | 全局队列字节总上限 |
| `YURI_RELAY_SERVER_MAX_BUFFERED_AMOUNT` | `2097152` | WebSocket 发送缓冲水位阈值 |
| `YURI_RELAY_SERVER_MAX_CONTROL_QUEUE_ENTRIES` | `256` | Host control 控制帧队列条目上限 |
| `YURI_RELAY_SERVER_MAX_CONTROL_QUEUED_BYTES` | `2097152` | Host control 控制帧队列字节上限 |
| `YURI_RELAY_SERVER_PUMP_RETRY_MS` | `25` | 背压重试间隔（ms） |
| `YURI_RELAY_SERVER_HEARTBEAT_MS` | `30000` | WebSocket 心跳间隔（ms） |
| `YURI_RELAY_SERVER_HANDSHAKE_MS` | `10000` | TCP/WebSocket 握手准入超时（ms） |
| `YURI_RELAY_SERVER_CLOSE_DEADLINE_MS` | `5000` | 强制关闭超时（ms） |
| `YURI_RELAY_SERVER_ADMISSION_WINDOW_MS` | `60000` | 准入滑动窗口时长（ms） |
| `YURI_RELAY_SERVER_MAX_ADMISSIONS_PER_IP` | `120` | 单 IP/角色每窗口准入上限 |
| `YURI_RELAY_SERVER_MAX_HOST_CONTROL_ADMISSIONS_PER_IP` | `30` | 单 IP 每窗口 `host-control` 准入上限 |
| `YURI_RELAY_SERVER_MAX_HOST_CONTROL_ADMISSIONS_PER_SERVER` | `12` | 单 `serverId` 每窗口 `host-control` 准入上限 |
| `YURI_RELAY_SERVER_MAX_ADMISSION_ENTRIES` | `10000` | 准入记录表容量上限 |
| `YURI_RELAY_SERVER_ID_ATTEMPTS` | `4` | 随机 `connectionId` 碰撞重试次数 |

### 2.5 Push Relay 环境变量全表与 SQLite 契约

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `YURI_PUSH_RELAY_HOST` | `127.0.0.1` | 监听地址 |
| `YURI_PUSH_RELAY_PORT` | `8788` | 监听端口 |
| `YURI_PUSH_RELAY_TRUST_PROXY` | `false` | 信任单跳反代替换后的 `X-Forwarded-For` |
| `YURI_PUSH_RELAY_DATABASE_PATH` | `./data/push-relay.sqlite` | SQLite 路径（Docker 默认 `/data/push-relay.sqlite`） |
| `YURI_PUSH_RELAY_TIMESTAMP_SKEW_MS` | `300000` | 签名时间戳允许偏差（ms） |
| `YURI_PUSH_RELAY_REPLAY_MS` | `600000` | 防重放窗口（ms，须 `>= 2 * TIMESTAMP_SKEW_MS`） |
| `YURI_PUSH_RELAY_MAX_REPLAY_ENTRIES` | `10000` | 防重放记录上限 |
| `YURI_PUSH_RELAY_REGISTER_LIMIT_PER_MINUTE` | `60` | 单 Client IP 每分钟注册上限 |
| `YURI_PUSH_RELAY_SEND_LIMIT_PER_MINUTE` | `60` | 单 Client IP 每分钟发送上限 |
| `YURI_PUSH_RELAY_SERVER_SEND_LIMIT_PER_MINUTE` | `120` | 单 `serverId` 每分钟发送上限 |
| `YURI_PUSH_RELAY_MAX_TOKENS` | `100000` | 持久化设备 Token 绑定上限 |
| `YURI_PUSH_RELAY_MAX_IN_FLIGHT` | `64` | 最大并发 APNs 投递数 |
| `YURI_PUSH_RELAY_APNS_KEY_ID` | 必填 | Apple APNs Key ID |
| `YURI_PUSH_RELAY_APNS_TEAM_ID` | 必填 | Apple Team ID |
| `YURI_PUSH_RELAY_APNS_BUNDLE_ID` | `com.yee94.yuri` | 默认 App Bundle ID |
| `YURI_PUSH_RELAY_APNS_P8` | 必填（除非设置 path） | APNs `.p8` PEM 内容（支持字面 `\n`） |
| `YURI_PUSH_RELAY_APNS_P8_PATH` | 未设置 | APNs `.p8` 文件路径（当 `APNS_P8` 为空时读取） |
| `YURI_PUSH_RELAY_APNS_APPS_JSON` | 未设置 | 最多 32 个附加 App 配置（隔离 JWT 与 HTTP/2 连接） |

**SQLite 持久化兼容契约**：
- 与 `packages/relay-server` 共用完全相同的 `push-relay.sqlite` 表结构（含 `bundle_id` 可空列），现有数据卷可直接挂载升级。
- 单数据库单写入进程约束：不要让多个 Push 实例并发打开同一个 SQLite 文件。

---

## 3. 安全不变量

1. **端到端加密边界**：Layer 1 只透传不透明 Layer 2/3 加密帧，不解密应用正文、不接触配对密钥或 Client Bearer 凭证。
2. **进程与密钥隔离**：推荐将 `yuri-relay` 与 `yuri-push-relay` 分进程部署；Layer 1 与 Cloudflare Workers 绝不持有 Apple `.p8` 私钥或设备 Token 数据库。
3. **Host 身份强校验**：所有 Host 升级与 Push 写操作均强制 P-256 验签、规范化 JWK 字节比对、`SHA-256(pk) == serverId` 绑定与滑动防重放。
4. **反代与来源可信性**：默认监听 `127.0.0.1`；仅在入口完全由可信反代隔离并替换 `X-Forwarded-For` 为单一 IP 时开启 `TRUST_PROXY`。Workers 仅认 `CF-Connecting-IP`。
5. **零敏感日志**：运行日志与健康检查响应严禁输出 Query 字符串、`sig`、`pk`、`grant`、加密载荷、APNs `.p8` 私钥及设备 Token。
6. **容器与系统最小权限**：Docker 运行在 `distroless/static-debian12:nonroot`（只读根文件系统、`cap_drop: ALL`、`no-new-privileges:true`）；systemd 模板启用 `ProtectSystem=strict`、`MemoryDenyWriteExecute=true` 及专用非登录用户。

---

## 4. 独立 Release 流程与门禁

独立发布由两个 GitHub Actions 工作流编排，与主产品 `v*` 发版及旧 `relay/v*` 发版完全解耦：

- [`.github/workflows/relay-native-release.yml`](../../.github/workflows/relay-native-release.yml)
- [`.github/workflows/relay-native-docker.yml`](../../.github/workflows/relay-native-docker.yml)

### 标签与版本约束

| 通道 | Tag 格式 | GitHub Release | Docker Tag |
| --- | --- | --- | --- |
| 稳定版 | `relay-native/vX.Y.Z` | `prerelease: false`、`make_latest: false` | `:<X.Y.Z>` + `:latest` |
| 预发布 | `relay-native/vX.Y.Z-beta.N`（含 `-`） | `prerelease: true`、`make_latest: false` | 仅 `:<X.Y.Z-beta.N>`（**绝不覆写 `:latest`**） |

- `relay-native/v*` 发布始终设置 `make_latest: false`，确保不覆盖主产品 `v*` 的 `/releases/latest` 自动更新源。
- 发布前必须在同一个提交中同步 `packages/relay-native/package.json` 的 `version` 与 `packages/relay-native/Cargo.toml` 的 `[workspace.package].version`。

### 发布门禁与产物矩阵

1. **身份门禁**：所有 Job 均强制校验 `vars.YURI_RELEASE_IDENTITIES_VERIFIED == "true"`。
2. **自动化测试门禁**：运行 `cargo test --workspace`、`build:native`、`build:wasm`、`bunx vitest run --project @yuriai/relay-native`、仓库中立性检查与旧品牌审计。
3. **5 端静态二进制矩阵 + `SHA256SUMS.txt`**：
   - `yuri-relay-native-v<version>-linux-x86_64-musl.tar.gz`
   - `yuri-relay-native-v<version>-linux-aarch64-musl.tar.gz`
   - `yuri-relay-native-v<version>-darwin-arm64.tar.gz`
   - `yuri-relay-native-v<version>-darwin-x86_64.tar.gz`
   - `yuri-relay-native-v<version>-windows-x86_64.zip`
4. **Cloudflare Workers WASM Bundle**：
   - `yuri-relay-native-worker-v<version>.tar.gz`（内含已编译 `worker/wasm/yuri_relay_wasm.wasm`、`worker/`、`wrangler.jsonc`），支持在 `workflow_dispatch` 开启 `deploy_worker=true` 且配置 `CLOUDFLARE_API_TOKEN` 时自动 `wrangler deploy`。
5. **多架构 Docker 镜像**：
   - 原生 `ubuntu-latest`（`linux/amd64`）与 `ubuntu-24.04-arm`（`linux/arm64`）分端按 digest 推送并由 `docker buildx imagetools create` 合并至 `${DOCKERHUB_USERNAME}/yuri-relay-native`。
6. **演练模式**：可通过 `workflow_dispatch` 传入 `dry_run=true` 执行完整的校验、测试、5 端构建、WASM 打包与双架构 Docker 构建而不对外推送。
