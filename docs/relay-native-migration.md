# 从 Node.js Relay 迁移到 Rust 原生 Relay

> 适用版本：`@yuriai/relay-native` 0.4.x（本文基于 `0.4.0-beta.26` 编写）
> 基线契约：[`packages/relay-server/DOCUMENTATION.md`](../packages/relay-server/DOCUMENTATION.md)
> 原生实现契约：[`packages/relay-native/DOCUMENTATION.md`](../packages/relay-native/DOCUMENTATION.md)
> 性能报告：[`packages/relay-native/BENCHMARK.md`](../packages/relay-native/BENCHMARK.md)

本文面向已经在运行 `packages/relay-server`（Node.js 版 Layer 1 Relay / APNs Push Relay）的部署方，说明如何在不改客户端、不改 Host、不迁数据的前提下切换到 `packages/relay-native`，并给出上线验证、回滚和性能参考。

---

## 1. 一页结论

| 项目 | 迁移影响 |
| --- | --- |
| Yuri Host / 各端客户端 | 不需要改代码，也不需要改 `wss://` 地址 |
| 数据库 | SQLite 表结构一致，现有 `push-relay.sqlite` 可直接复用 |
| 反向代理 | 路由和路径不变；保留 WebSocket 升级与 `X-Forwarded-For` 覆盖即可 |
| CLI / 环境变量 | 参数名、默认值、优先级一致；原生版额外提供 `--healthcheck` |
| 回滚 | 保留旧镜像/二进制即可切回；同一版本区间无需回滚数据库 |
| 部署形态 | Docker、Linux systemd、macOS launchd、Windows、Cloudflare Workers 均独立支持 |

迁移的本质是**替换 Relay 进程**，不是更换协议。原生版与 Node.js 版共享同一套线协议、关闭码、控制帧、HTTP 路由、环境变量与 SQLite schema。

---

## 2. 兼容性边界

| 能力 | Node.js Relay | Rust 原生 Relay | 迁移注意 |
| --- | --- | --- | --- |
| Layer 1 WebSocket 协议 | 基线 | 完全一致 | 保留原 `YURI_RELAY_SERVER_PATH` 与公网 URL 路径 |
| 关闭码 `4001/4002/4003/4008/4010/4029/1008/1012/1000` | 基线 | 完全一致 | 客户端重连逻辑不用改 |
| Host control 控制帧 `sync/connected/disconnected` | 基线 | 完全一致 | Host 无感 |
| `/healthz`、`/readyz` | 有 | 有 | 原生版可用二进制自带 `--healthcheck` |
| `/v1/push/*` 五个接口 | 有 | 有 | Combined 或独立 Push 进程均可 |
| Push SQLite schema（含 `bundle_id`） | 基线 | 完全一致 | 单文件只允许一个 Push 进程写入 |
| 31 项 `YURI_RELAY_SERVER_*` 限额 | 基线 | 完全一致 | 原有调优参数可原样复制 |
| 14 项 `YURI_PUSH_RELAY_*` | 基线 | 完全一致 | APNs `.p8` 仍只给 Push 进程 |
| Cloudflare Workers 绑定/DO/migration | `YURI_RELAY` / `YuriRelay` / `relay-v1` | 完全一致 | 可原地 `wrangler deploy`；Workers 不含 Push |
| 日志格式 | Node 风格 | 原生实现 | 不要把日志文本当契约解析；两版都不输出 Query、`sig`、`pk`、Token |
| 运行时依赖 | Node.js 24 | 无（musl 静态 + 内嵌 SQLite） | 镜像基于 `distroless/static:nonroot`，UID/GID `65532` |

不要依赖的差异：启动日志文案、进程内指标命名、`docker stats` 的具体内存基线。除此之外，迁移不需要业务侧适配。

---

## 3. 迁移前检查清单

- [ ] 记录现网 Relay 的全部环境变量，尤其是 `YURI_RELAY_SERVER_PATH`、`YURI_RELAY_SERVER_PUBLIC_URL`、限额与 `*_TRUST_PROXY`。
- [ ] 确认公网 TLS 入口支持 WebSocket Upgrade，且读超时足够长（建议 `3600s`）。
- [ ] 确认反代**覆盖**而不是追加 `X-Forwarded-For`（原生版只信任单跳替换后的值）。
- [ ] 记录 Relay 的直连 TCP 对端 IP 数；反代后所有连接来自同一 IP，需要按需调高 `YURI_RELAY_SERVER_MAX_RAW_SOCKETS_PER_IP`。
- [ ] 备份 Push 的 SQLite 文件与 APNs `.p8`（只读挂载，迁移过程不要复制进 Layer 1 容器）。
- [ ] 确认目标机器架构：`linux/amd64` 或 `linux/arm64`。
- [ ] 预留一个并行验证端口（例如 `8789`），先灰度再切流量。

---

## 4. 方式 A：Docker（推荐）

### 4.1 获取镜像

发布流程会产出多架构镜像 `<registry>/yuri-relay-native:<version>`。发布前或需要自定义时，直接从源码构建：

```sh
cd packages/relay-native
docker build -t yuri-relay-native:<version> .
```

从源码构建时，Compose 中的 `image` 使用本地构建的标签。使用已发布镜像时，从对应版本的发布记录确认镜像地址和 digest，再拉取或部署该版本。

### 4.2 替换 compose 中的镜像

Node.js 版与原生版的 compose 结构基本一致，核心变化只有镜像、健康检查和入口：

```yaml
services:
  relay:
    # 旧：image: <registry>/yuri-relay:<old-version>
    image: <registry>/yuri-relay-native:<version>
    ports:
      - "127.0.0.1:8787:8787"
    environment:
      YURI_RELAY_SERVER_HOST: "0.0.0.0"
      YURI_RELAY_SERVER_PORT: "8787"
      YURI_RELAY_SERVER_PATH: "/ws"
      YURI_RELAY_SERVER_PUBLIC_URL: "wss://relay.example.com/ws"
      YURI_RELAY_SERVER_TRUST_PROXY: "true"
      # 沿用旧实例的限额，并按反代聚合后的并发量配置 MAX_RAW_SOCKETS_PER_IP
    healthcheck:
      test: ["CMD", "/usr/local/bin/yuri-relay", "--healthcheck"]
      interval: 30s
      timeout: 5s
      start_period: 5s
      retries: 3
    restart: unless-stopped
    read_only: true
    tmpfs:
      - /tmp:size=16m,mode=1777
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    stop_grace_period: 30s
```

如果沿用 Combined Push（同一进程挂载 `/v1/push/*`），把原 Push 环境变量一起带过来即可；推荐仍按旧部署把 Push 拆成独立进程：

```yaml
  push:
    image: <registry>/yuri-relay-native:<version>
    entrypoint: ["/usr/local/bin/yuri-push-relay"]
    ports:
      - "127.0.0.1:8788:8788"
    volumes:
      - push_data:/data
      - /etc/yuri-relay/AuthKey.p8:/run/secrets/apns_p8:ro
    environment:
      YURI_PUSH_RELAY_HOST: "0.0.0.0"
      YURI_PUSH_RELAY_PORT: "8788"
      YURI_PUSH_RELAY_DATABASE_PATH: /data/push-relay.sqlite
      YURI_PUSH_RELAY_APNS_P8_PATH: /run/secrets/apns_p8
      # 其余 APNs / 限额参数原样复制旧实例
    healthcheck:
      test: ["CMD", "/usr/local/bin/yuri-push-relay", "--healthcheck"]

volumes:
  push_data:
```

将 `push` 加到 `services:` 下，`volumes:` 放在 Compose 顶层。原生镜像以 `65532:65532` 运行。确认 Push 进程对数据库文件和目录有写权限，并能读取只读挂载的 `.p8`。迁移已有命名卷时同样检查权限，包括 SQLite 的 WAL 和 SHM 文件。若使用 Combined 模式，数据库和密钥挂载到 Combined 容器。

### 4.3 并行灰度，再切流量

最稳妥的方式是让新旧实例同时在线，用不同端口验证，再改反代上游：

1. 旧实例保持 `127.0.0.1:8787`，路径 `/ws`。
2. 新实例起在 `127.0.0.1:8789`，路径先沿用 `/ws`（或使用独立路径如 `/relayp/ws`）。
3. 增加临时域名或路径指到 `8789`。让测试 Host 与测试客户端使用同一个灰度 URL，验证注册和双向转发。两个实例各自维护连接状态。
4. 验证通过后，用原正式路径和 URL 配置新实例，将正式 WebSocket 路由指向 `8789`，再重新加载 Nginx。安排短暂重连窗口并确认 Host 与客户端均已回连。迁移 Push 时先停旧写入进程，再启动新写入进程并切换 Push 路由。
5. 确认新实例连接与转发稳定后，保留旧版配置和镜像用于回滚。若 Push 仍由旧实例承载，继续运行旧 Push 服务。

```nginx
# 反代要点：路径前缀保留时，proxy_pass 不要带 URI
location /ws {
    proxy_pass http://127.0.0.1:8789;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr; # 覆盖，不要用 $proxy_add_x_forwarded_for
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    proxy_buffering off;
}

location = /healthz { proxy_pass http://127.0.0.1:8789/healthz; }
location = /readyz  { proxy_pass http://127.0.0.1:8789/readyz;  }
```

如果使用独立路径（例如 `/relayp/ws`），`YURI_RELAY_SERVER_PATH`、`YURI_RELAY_SERVER_PUBLIC_URL` 与 nginx `location` 三者必须完全一致。

### 4.4 回滚

并行部署时，将正式路由指回旧上游。原地替换时，恢复旧镜像及对应的入口、环境变量、挂载和健康检查，再重新部署。验证 Host 和客户端重新连通。回滚 Push 时先停新写入者，再启旧写入者。若旧版本早于多 App Push 支持，使用升级前与该版本匹配的数据库备份。

---

## 5. 方式 B：Linux systemd 单二进制

不用 Docker 时，安装静态二进制并用仓库自带 unit 常驻：

```sh
# 安装（自动校验 SHA256SUMS.txt）
curl -fsSL https://raw.githubusercontent.com/yee94/yuri/main/packages/relay-native/deploy/install.sh | sudo bash

# 或指定版本与目录
./deploy/install.sh --version <version> --install-dir /usr/local/bin
```

```sh
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin yuri-relay
sudo install -d -m 0755 /etc/yuri-relay
sudo install -m 0640 -o root -g yuri-relay deploy/systemd/yuri-relay.env.example /etc/yuri-relay/yuri-relay.env
sudo cp deploy/systemd/yuri-relay.service /etc/systemd/system/yuri-relay.service
sudo systemctl daemon-reload
sudo systemctl enable --now yuri-relay
```

`/etc/yuri-relay/yuri-relay.env` 直接沿用旧实例的环境变量。Push 用独立的 `yuri-push-relay.service` 与独立 SQLite 文件，保持 `.p8` 只授予 Push 用户。

---

## 6. 方式 C：Cloudflare Workers（仅 Layer 1）

与旧 Worker 保持相同的 Worker 名称、Durable Object 绑定和 `relay-v1` migration，可原地替换：

```sh
cd packages/relay-native
bun run build:wasm
npx --yes wrangler@4.156.1 deploy --config wrangler.jsonc
```

- 默认 `YURI_RELAY_HIBERNATION="false"`，行为与旧版一致；需要 DO WebSocket Hibernation 时设为 `"true"`。
- Workers 不持有 APNs `.p8`，Push 需单独部署 `yuri-push-relay`，并在 Host 上配置 `YURI_PUSH_RELAY_URL`。
- Workers 只信任边缘注入的 `CF-Connecting-IP`，会忽略入站 `X-Forwarded-For`。

---

## 7. 上线验证

```sh
# 1. 健康与就绪
curl -fsS https://relay.example.com/healthz
curl -fsS https://relay.example.com/readyz
```

```sh
# 2. WebSocket 路径与协议校验
#    - 合法 client 参数、目标 Host 不在线 -> 应关闭于 4008
#    - 畸形 query -> 应关闭于 1008
node --input-type=module - <<'NODE'
const base = 'wss://relay.example.com/ws';
const probe = (url) => new Promise((resolve) => {
  const ws = new WebSocket(url);
  const timer = setTimeout(() => { ws.close(); resolve('timeout'); }, 10000);
  ws.onclose = (event) => { clearTimeout(timer); resolve(`${event.code} ${event.reason}`); };
  ws.onerror = () => {};
});
const serverId = Buffer.alloc(32, 7).toString('base64url');
console.log('valid-client:', await probe(`${base}?v=1&role=client&serverId=${serverId}`));
console.log('malformed  :', await probe(`${base}?v=1&role=client`));
NODE
```

```sh
# 3. 观察容器
docker ps --filter name=relay --format '{{.Names}} {{.Status}} {{.Ports}}'
docker logs --tail 100 <relay-container>
docker stats --no-stream <relay-container>
```

补充验证：

- 让一台测试 Host 连接，确认收到 `sync` / `connected` / `disconnected` 控制帧，并且客户端能建立隧道。
- Push 侧注册一次设备 Token，再发一条测试推送；确认 SQLite 文件只有一个写入进程。
- 观察 `4029`（限额/背压）、`4003`（control 心跳超时）、`4002`（重复 data 连接）是否异常升高。

---

## 8. 性能参考

以下数据来自同一台机器上的 Head-to-Head 压测，完整报告与复现方式见 [`packages/relay-native/BENCHMARK.md`](../packages/relay-native/BENCHMARK.md)。

测试环境：Apple M4 Pro（12 逻辑核）、64 GiB、macOS arm64、Node.js v24.18.0、Rust 1.99.1，日期 2026-12-07。

| 指标 | Node.js Relay | Rust 原生 Relay | 变化 |
| --- | ---: | ---: | ---: |
| 冷启动到 `/readyz` 200（P50） | 47.66 ms | 3.41 ms | 快 13.97x |
| 空闲 RSS | 62.05 MiB | 2.92 MiB | 低 21.24x |
| 运行时 + Relay 产物 | 115.36 MiB | 4.48 MiB | 小 25.73x |
| 握手鉴权 QPS（真实 P-256） | 5497.4 req/s | 10555.0 req/s | 高 1.92x |
| 50 条并发隧道峰值 RSS | 94.00 MiB | 19.03 MiB | 低 4.94x |
| 50 条并发隧道 RTT P99 | 6.32 ms | 5.15 ms | 低 1.23x |
| 背压下探针 RTT P99（1 重流 + 10 探针） | 15.00 ms | 10.63 ms | 低 1.41x |

需要如实说明的边界：

- 单隧道 64 KiB 帧吞吐为 `535.1 MB/s`，比 Node.js 的 `583.0 MB/s` 低约 8%；1 KiB / 16 KiB 帧则分别快 2.39x / 2.04x。迁移收益主要来自内存、冷启动、握手与高并发尾延迟，不是所有大帧场景都更快。
- Workers 控制面微基准中，Rust WASM 为 `2340.1 ops/s`，JS 为 `11487.6 ops/s`。这组数字只衡量控制面核心，不能推断整个 Worker 的吞吐。
- 压测是单机合成负载，不等同于生产容量。切换前建议在自己的机器上用同一脚本跑一遍：

```sh
bun run --cwd packages/relay-native build
node packages/relay-native/bench/benchmark.mjs --write-report
```

---

## 9. 常见问题

**容器起来了但 healthcheck 一直失败**

`--healthcheck` 探针访问容器内 `127.0.0.1:<YURI_RELAY_SERVER_PORT>/healthz`。确认端口与进程一致，并给 `start_period` 留出启动时间。

**所有客户端被限流成同一个 IP**

反代没有覆盖 `X-Forwarded-For`，或者没有开启 `YURI_RELAY_SERVER_TRUST_PROXY=true`。两者必须同时满足；反代侧使用 `$remote_addr`，不要用 `$proxy_add_x_forwarded_for`。

**大帧被 4029 关闭**

按现有业务帧大小设置 `YURI_RELAY_SERVER_MAX_FRAME_BYTES` 与队列字节限额。旧实例的调优值可以直接复制，不要只改其中一项。

**Push 启动即退出**

Combined 模式只要设置了任意非空 `YURI_PUSH_RELAY_APNS_*`，就会挂载 `/v1/push/*` 并校验必填 APNs 字段；缺字段时拒绝启动是预期行为。推荐继续使用独立 Push 进程。

**挂载目录后 Push 无法写 SQLite**

检查 `65532:65532` 是否有数据库目录及文件的写权限。同一个 SQLite 文件只允许一个 Push 进程写入。

**想保留旧实例做 A/B**

新旧实例可以同时运行在不同端口/路径。只要 Host 的 Relay URL 指向哪一个，流量就落在哪一个；切换只改 nginx 上游或 Host 配置。

---

## 10. 发布与获取

- 源码与部署资产：`packages/relay-native`（`Dockerfile`、`docker-compose.yml`、`docker-compose.push.yml`、`deploy/`）。
- 独立发布通道：`relay-native/vX.Y.Z`（预发布带 `-beta.N`）会产出 GitHub Release（5 端静态二进制 + `SHA256SUMS.txt` + Workers WASM bundle）、npm 包与多架构 Docker 镜像 `<registry>/yuri-relay-native:<version>`。
- 预发布版本只推 `:<version>`，不会覆盖 `:latest`；稳定版才更新 `:latest`。
- 发布工作流要求仓库变量 `YURI_RELEASE_IDENTITIES_VERIFIED=true`，以及 `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN`（镜像）和 `NPM_TOKEN`（npm）。镜像未发布时请使用源码构建，不要依赖不存在的 tag。
- 发布前必须在同一提交同步 `packages/relay-native/package.json` 与 `packages/relay-native/Cargo.toml` 的 `[workspace.package].version`。
