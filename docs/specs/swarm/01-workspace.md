# Yuri Y1–Y3 · 工作空间、目录与移动端

[总规格](../yuri-swarm.md) · 待实现。用户只选项目和会话。桌面或 Linux 的完整节点可以发布服务，手机默认只查当前需要的内容。所有入口使用同一资源身份和目标端授权。

## Y1 · 身份、连接和权限

依赖 `tandem.network/1` T1–T5。客户端和 Gateway 分别通过宿主适配器访问 Tandem，同进程同一身份只保留一个连接管理器。用户账号、设备审批、服务租约和物理路径只由 SDK 维护。Gateway 按已验证的主体映射 Yuri 空间，不接受请求体自报的租户或身份。

```text
Principal   = (issuerId, accountId, networkId, appId, deviceId, instanceId)
Instance    = (deviceId, gatewayId, runtimeId)
Resource    = (spaceId, projectId, locationId?, sid?, writerEpoch?)
Grant       = (subject, audience, resource, operations, membershipEpoch,
               policyRevision, expiresAt, delegationChain?)
Request     = (version, requestId, operation, resource, expectedRevision?, payload)
Response    = (requestId, servingInstance, revision?, coverage?, data | error)
```

`instanceId` 标识应用实例。完整节点需认证绑定其 `gatewayId`，一个 Gateway 可提供多个 `runtimeId`。手机无需运行 Gateway。`principal` 与 `grant` 由经过验证的通道上下文提供。资源 ID 不包含 IP、Hub、临时凭据、当前网络或文件路径。

| 命名服务 | 发布资格 | 可处理的业务 |
| --- | --- | --- |
| `catalog` | 持有获准分区且能报告覆盖进度 | 项目、会话引用、记忆、事项、用量、配置的范围查询与获准变更 |
| `session` | 当前写入实例，或具有已验证历史副本的只读实例 | 分页、状态订阅、写入、提问、审批、队列与回执。只读实例拒绝实时操作 |
| `workspace` / `fleet` | 持有工作位置或设备权限的实例 | 文件、工作树、Git、搜索、预览、终端、委派与主机操作 |
| `plugin` / `provider` | 满足 [Y5、Y6](02-runtime.md) | 插件方法调用、指定服务访问 |
| `worker` / `folio` | 获准执行任务或提供完整分区的实例 | [Y7](03-automation.md) 的任务与结果、F3 的缺口交换 |
| `desktop` | 被控端已启用并同意的目标 | 远控会话、输入、媒体与单独授权的剪贴板 |

调用顺序固定为 `watch → 业务过滤 → select → open → 目标复核 → 发送`。候选集以授权、功能版本、资源和所需进度过滤。目标拒绝、退出或撤销立即停止。只有 SDK 确认尚未发送时可自动改选。请求开始后的故障由业务回执处理。一次切路不得触发资源重新登记或活动排序。

沿用 [Fleet 访问级别](../../../packages/gateway/src/domains/remote-hosts/fleet-types.ts#L3) 与[目标复核](../../../packages/gateway/src/domains/remote-hosts/service.ts#L1044)。`off` 不接受 Agent 操作，`read-only` 仅暴露获准的只读查询，`delegate` 允许受控委派，`full` 才允许直接主机文件工具和命令。读会话、写会话、远控、剪贴板、模型和插件各自有授权。转发保留原始调用者并逐跳收窄。禁止从可连通、同账号或回环地址推断放行。策略降低时中断不再允许的操作，失效旧缓存与票据。成员离线授权服从 T5，本机可对敏感操作要求在线检查。

## Y2 · 目录、会话和恢复

依赖 `folio.replication/1` F1–F5。每个完整节点使用 SQLite 保存获准数据及来源映射。下表是逻辑唯一键和更新条件，表名可按实现调整。所有键均以空间隔离。

| 记录 | 唯一键 | 写入规则 |
| --- | --- | --- |
| 项目与位置 | `projectId`、`locationId` | 项目可关联多位置。位置绑定目标实例与真实工作树，重命名不更换 ID。相同仓库或路径不能自动合并 |
| 来源映射 | `gatewayId, runtimeId, nativeWorkspaceId, nativeSessionId` | 首次由获准发布者生成稳定 `sid`，重入返回原 ID。真实路径仅由来源解析。重复连接不能再发布一份 |
| 会话引用 | `sid` | 存放父子关系、标题、位置、内容修订、已完成位置、写入代次和可选副本。只接受当前写入者的递增内容修订 |
| 组织状态 | `collectionId, resourceId, field` | 排序按位置与真实活动更新，重连不改变顺序。已读取同一历史上的最高已读位置，显式标未读独立保存。任务视图归档与项目归档分离 |
| 分区状态 | `scope, actor` 与 `scope, actor, seq` | F2 同一事务提交操作、投影、向量和待发项。拒绝跨分区的虚假统一确认 |
| 命令回执 | `sid, commandId` 或 `projectId, createId` | 保存目标、请求摘要、原生输入 ID、代次、受理状态和最终回执。重试不能修改原命令 |
| 迁移映射 | `legacyHubId, legacyHostId, legacyResourceId` | 保留旧入口到已核实资源的映射，不能用于授权。未核实时只读保留 |

新增目录投影与 [最近会话索引](../../../packages/gateway/src/domains/sessions/session-index.ts#L259) 分离。初始从权威来源逐目录分页，先返回最近和置顶，后台补齐历史、归档和可见子会话。沿用可见性过滤。用扫描开始位置接续实时变更，逐项核对修订。页失败、重复游标或上游截断只标记该范围不完整。只有显式删除或同一切点的完整枚举才能清理。关闭一个入口不删除源数据。

Folio 分区按权限和集合划分。会话分区由发布者在首次创建时分配并持久化，满后开新分区。编辑标题不迁移分区。原型验证每分区 500–1,000 个轻量键，生产阈值以实际字节、内存和延迟确定。目录数据不携带正文、工具结果、提示词或附件。用户选择保留的副本按完成回合和块清单单独复制，内容和进度校验通过后再发布只读副本资格。

### 应用操作

复用既有 Gateway 的领域处理函数和登录检查。下列新增操作是命名服务的版本化调用，SDK 不需要了解路径或实现一套业务 HTTP 路由。

| 操作与方向 | 请求 payload | 成功或失败 |
| --- | --- | --- |
| `catalog.page` 客户端 → 目录 | `collection, filter, afterAnchor?, limit, minimumCoverage?` | `items, nextAnchor?, coverage, complete, missingScopes`。不完整不得推导删除 |
| `catalog.watch` 客户端 ⇄ 目录 | `scopes, since` | 返回 `changed(scope, revision)` 提示。断档重新读快照。多窗口共享所需订阅 |
| `session.open` 客户端 → 来源 | `sid, before?, knownContentRevision?` | `page, next?, writerEpoch, contentRevision, eventCut, liveState?`。副本返回覆盖位置，不能报告实时状态 |
| `session.watch` 客户端 ⇄ 来源 | `sid, writerEpoch, afterEvent` | 先补发再进入实时流。用同一来源和代次的序号去重，游标过期补尾页 |
| `session.command` 客户端 → 写入实例 | `commandId, writerEpoch, kind, inputId?, pendingId?, expectedRevision?, body` | `admitted, duplicate, conflict, pending, rejected`。原始内容只发给目标 |
| `session.receipt` 客户端 → 原受理实例 | `sid, commandId` 或 `projectId, createId` | `unknown, accepted, completed, rejected`。未查到不代表上游未执行 |
| `workspace.search` 客户端 → 获准来源 | `query, scope, cursor?` | 以 `sid` 和命中位置合并，返回来源覆盖和缺失，不能把离线来源解释为零命中 |

**运行状态。** 运行中、等待输入、审批与排队来自当前实例的实时快照与连续事件。订阅过期变为未知。切路携带原消费位置。重连先 GET 权威快照，并从覆盖切点补齐事件。无法提供原子切点时，来源先缓存事件，再读快照、重放去重并复核。重置、回退、撤权和换代使旧响应失效。侧栏、会话页和移动端状态共用同一投影。

**受理与幂等。** 发送前客户端持久化目标和 ID。写入端串行受理，先记待处理意图，再用同一原生输入 ID 提交。相同命令不同摘要返回 `conflict`。进程中断后按原生 ID 核实再补回执。无法确认的操作显示待核对。保留插话、排队、附件和取消语义。两台设备回答同一提问或审批时只接受当前回合第一份有效回复。切换目录节点不能改写受理目标。

**接管。** 同一 `sid` 只有一个写入实例。原实例冻结新命令，排空未决工具，导出引擎状态、回执和工作树，接收方核验后准备新代次。来源持久化不可逆的退役记录与唯一交接凭据后，目标才能从下一代次开始写入。交接确认丢失重取同一凭据，禁止双方同时解冻。原机离线、引擎不支持或有未决副作用时只允许读副本或显式创建新分支会话。

## Y3 · 移动端和原生接入

**应用自己建流，全程不需要 VPN。** iOS 与 Android 随壳分发 Tandem 嵌入库。通过原生桥接把应用显式发起的请求交给 `Network.open` 返回的流。无需系统解析虚拟域名、VPN 授权、TUN、Packet Tunnel、`VpnService`、设备管理权限或全局网络代理。与系统已有 VPN 并存，尊重正常网络与局域网权限。直连受限时可走策略允许的 Tandem 中继。不能用系统 VPN 做失败兜底。

| 流量 | 处理方式 |
| --- | --- |
| HTTP、SSE、WebSocket、Range 与预览 | 复用当前请求、认证和订阅入口，底层接应用内字节流。保持头、状态码、分段、取消、背压和 URL 限权。仅向批准的服务发送 |
| GUI 插件和 WebView | 复用 [iOS](../../../packages/nsh/ios/GuiNetworkGateway.swift) 与 [Android](../../../packages/nsh/android/src/com/yee94/yuri/nsh/GuiNetworkGateway.java) 受限资源桥。只为相应预览或插件处理请求，不注册系统代理 |
| 远控 | 固定已授权目标，媒体直接交给原生编解码。T5 处理路径、输入序号和可靠流。保留虚拟屏、隐私、剪贴板和锁屏，不经过目录节点 |
| ASR、TTS 与推送 | 保留已授权的客户端直连语音服务。系统通知只提示更新，前台重新查询。实时活动由唯一有效代次的更新者管理，移交不改变会话归属 |

移动端保存身份、已读分区进度、最近页、已授权内容、草稿和待确认命令。默认不下载整个工作空间、模型凭据或插件后端。先显示 [已有缓存](../../../packages/nsh/session-index-read.ts)，自动选择满足最低进度的目录节点。新服务使用稳定排序锚点继续，不能复用旧数据库游标。候选向量落后或互不可比时保留旧页并按缺口补齐，禁止倒退。不同目录可由不同节点服务。

目录切换不调用整窗 `switchConnection`，不得清空会话、滚动位置、输入草稿与既有媒体流。应用挂起时允许连接回收，恢复时先验证权限、重取必要快照再补事件。所有节点离线时只展示可核实的缓存或获准托管的快照，明确缺失范围。退出或撤权清理对应授权范围，不串用其他账号的缓存。

验收见 [集成规格](04-integration.md) 的 S01–S06、S15–S18。另以 Tandem TN09、TN10 作为移动端发行条件。
