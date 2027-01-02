# Y11 副本交换

`index.ts` 导出 `createReplica`、`ReplicaInstance`、`ReplicaDiagnostic` 和 `ReplicaDiagnosticListener`。宿主在工作区创建副本后订阅本地事件，关闭工作区前释放订阅。

```ts
const off = replica.onDiagnostic?.(event => monitor.recordReplicaProgress(event))
// Dispose with the owning workspace.
off?.()
```

`diagnostics.ts` 的事件兼容 `ReplicaProgressInput`。每次全体核对有一个临时 `runRef`，同一计划的分区用 `workRef` 关联，重派更换 `attemptRef`。`sourceDeviceId` 用于监控侧按权限过滤，`streamId` 只来自 `Network.request` 的本地开流回调。两者只供宿主使用，不能把原事件上网、写入日志或直接导出。未开流时可以没有 `streamId`。`elapsedMs` 使用本机单调时钟，分区计数是该计划内的累计值。`reassignedBytes` 是重派的预算，`duplicateBytes` 是重复接收量。订阅者独立异步消费，最多暂存 200 条，溢出优先丢弃旧的非终态事件。无订阅者时不为诊断读取计划进度。

## 能力和回退

- `planner-contract.ts` 描述 Folio 007 的宿主边界。`folio-loader.ts` 检测 `0x40` 能力和 SDK 的 `openPlanner`、`hasCapability`，直接加载原生库时检查四个 `folio_planner_*` 符号。原有 `folio.replication/1`、原始签名、授权和事务能力始终必需。
- `createReplica({ ..., multiSource: false })` 可关闭多来源。`replica.setMultiSourceEnabled?.(false)` 中断当前分配并从持久向量恢复旧交换。重新开启只影响后续轮次。开关由宿主管理。`setPaused(true)` 同时暂停双向同步，恢复后沿用既有核对机制。
- `sync()` 和未指定单端的 `catchUp()` 在有多个候选端且本机具备能力时使用 `PullRound`。单端和旧库保留旧交换。缺 `available` 的来源只做串行验证。仅对有授权且覆盖相关分区的来源调用 `network.estimate`，成本未知也可参与。每轮最多并行核对两个来源，确定存在日志缺口后，当前事件循环内已返回的摘要合并处理，后续摘要从持久进度继续。单端没有收集窗口。已同步分支只差一条、所有来源都能提供该条时，沿用串行增量交换，每个来源核对一次，总共只拉取一次。无差异时没有新增核对或计时器。
- 计划预算为两个来源、两批在途、三批暂存，单批沿用 `maxBatchBytes` 和 `maxBatchOps`。租期为 30 秒，`monotonicNow` 可注入单调毫秒，`now` 仍用于授权和公告的墙钟时间。宿主只调度最近的在途截止时间，不发续租请求。
- `sync-protocol.ts` 复用 `/v1/hello`、`/v1/coverage`、`/v1/want`、`/v1/ops`。`pull-round.ts` 保留原始签名信封，提交前再核对权限和本地版本。并发修改触发 `rebase`，同来源同区间的已验证缓冲区仅保留到下一组动作。成功写入 SQLite 并更新本地视图后才向 Folio 报告 `committed`。来源在公告中声明 `pullAck: 1` 时，计划器接收端才会发送 `POST /v1/applied`，请求含 `scope`、`batchId` 和该批次的连续 `vector`。服务端只为认证调用方记录确认。推送仍依赖各接收方自己的 `applied`。
- 对端公告 `inlineSync: 1` 后，全量发现可在不带分区名的 `/v1/coverage` 请求和响应中交换 `identity`，双方仍先校验原有签名与设备绑定。握手缓存只记录发送时已知的作者和接收方自身，并行握手中新发现的其他作者在下次交换中补充证明。若同一对端已有反向增量待推，已提交批次的回执可随 `/v1/ops` 的 `pullReceipt` 发送。该回执沿用 `/v1/applied` 的独立授权与向量校验。若其他来源卡住，下一事件循环独立发回执。没有延迟等待合并的步骤。旧端保留单独握手和确认。

## 分块快照恢复

`checkpoint-sync.ts` 在现有 HTTP 协议里协商 `partRead/1`。SDK 入口要求原生能力 `0x80` 和 `checkpointDigest`、`readCheckpointPart`、`openCheckpointRecovery`。仅有 C 库时，`checkpoint-parts.ts` 通过已有 F5 导入流核验签名与块摘要。未声明该能力的对端只收原有请求，日志已裁剪且没有其他合格来源时保留缺口。

1. 服务公告和 `POST /v1/coverage` 请求同时声明 `partRead: 'partRead/1'`。有读取与快照权限且日志不完整时，摘要才附 `checkpointId` 和 `manifestDigest`。仅有旧清单而没有已验证块的历史安装不会被宣称为可供来源。
2. 接收端通过 `POST /v1/manifest` 取得一份签名清单。签名者必须受本地信任，来源必须具备快照及对应写入或转发权限。当前没有单独的依赖块存储，带 `requiredBlocks` 的基线保持等待。F5 单清单上限为 64 MiB。
3. `POST /v1/wantPart` 使用 `scope`、协商能力、清单标识和摘要、`partId`、`offset`、`byteBudget`。响应为带相同标识和偏移的 `chunk`，字节以 base64 传输。只组合相同摘要的块，同一共享出口每次最多一个在途请求。坏块会换来源补齐。`replica_checkpoint_staging` 只暂存通过校验的完整块，重启后重新验证再复用。
4. 安装前复核授权和策略，在隔离的 F5 句柄重放本地未覆盖的日志。SQLite 同一事务切换视图、向量、清单和 `replica_checkpoint_parts`，保留本地日志与待发记录，清除对应暂存。安装后仅向实际提供数据且支持 `pullAck` 的来源确认签名切点，再按原协议补齐新尾部。手动 `installCheckpoint()` 保留原有的不可比向量拒绝规则。

## 时序验证

配置 `YURI_FOLIO_SDK_PATH` 指向 Folio 的 `sdk/replication.ts`，`YURI_FOLIO_LIB_PATH` 指向同版原生库。旧库对照可用 `YURI_FOLIO_LEGACY_LIB_PATH` 指定。运行 `bun run --cwd packages/gateway test -- src/domains/swarm/replica/`。`sync-coalescing.test.ts` 通过公开 `ReplicaInstance`、可控网络、虚拟时钟和真实 SQLite 提交验证以下行为。缺少支持计划器的制品时，多来源测试会跳过，不能将该次结果作为多来源验收。

| 编号 | 断言 |
| --- | --- |
| YR05 | 手动、写通知和周期核对重叠时复用范围，在途本地变化重算切点，持久化前暂停、迟到响应和恢复，慢订阅者的队列上限 |
| YR06 | 摘要或读取阻塞时独立分区推进，两段逆序接收，重复信封只应用一次，断开和到期重派，流标识只留在本机。种子 0–31 组合主来源、旧端能力、迟到顺序、SDK 与直接 FFI、到期与超期 |
| YR11 | 缺失持久向量、空响应、旧库与仅向量端、运行中关闭计划器、事务失败与重启后待发数据恢复 |

`YURI_SWARM_NIGHTLY=1` 把 YR06 扩到 0–999，额外变化路径成本和租期内的时钟事件。分块用例覆盖 SDK 和原生入口、离线作者、混合版本、摘要不匹配、重启续传、授权变化、并发编辑和共享出口。

## 本机对照

设置上面的 SDK 与原生库环境变量，从仓库根目录执行以下命令。保留标准输出第一行的全部样本，后续行是各组 P50、P95、请求数、响应体字节和业务吞吐量。

```sh
bun packages/gateway/src/domains/swarm/replica/benchmark.ts
YURI_REPLICA_BENCH_EDITS_ONLY=1 YURI_REPLICA_BENCH_ROUNDS=500 bun packages/gateway/src/domains/swarm/replica/benchmark.ts
YURI_REPLICA_BENCH_MBPS=20 bun packages/gateway/src/domains/swarm/replica/benchmark.ts
YURI_REPLICA_BENCH_MBPS=20 YURI_REPLICA_BENCH_SHARED=1 bun packages/gateway/src/domains/swarm/replica/benchmark.ts
```

默认每组预热一次、交替运行 30 轮。`YURI_REPLICA_BENCH_ROUNDS` 和 `YURI_REPLICA_BENCH_KIB` 调整轮数与正文大小，默认 512 KiB。单端与双端的单条变更复用已有副本，快照每轮使用全新接收库及同一份清单。计时覆盖真实 HTTP 回环、Folio 签名验证、SQLite 持久化和同步完成。限速模式按响应体字节模拟每条链路的带宽，`SHARED=1` 声明共同出口。测试使用合成身份，未经过 Tandem 传输和物理广域网。
