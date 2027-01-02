# Swarm catalog

## 加入与读取

`getInitialJoinProgress()` 只为首次加入现有空间、尚未完成镜像准入的新增节点返回进度。首设备、纯控制端、旧库升级和已完成准入的节点返回 `null`。任务中心按该进度展示本机临时任务，准入完成后移除。日常复制结果仅进入监控，不触发任务刷新。`retryInitialJoin()` 只提前执行当前等待重试的扫描或合并，沿用原准入校验。

`createCatalog` 的 `ready()` 只等待本机存储。`isMirrorReady()` 和 `getJoinProgress()` 反映镜像准入。首设备必须由宿主提供 `isFirstDevice` 证明。已存在空间保存已发现的目录目标向量，完整扫描后检查本机查询视图和就绪对端持有的本机写入向量。旧库升级和运维指定的接替节点沿用各自的校验流程。

`getJoinProgress().lastError` 区分发现失败 `discovery_failed`、没有对端 `no_peers`、没有就绪镜像 `no_ready_mirror`、授权拒绝 `peer_denied`、同步失败 `sync_failed` 和等待覆盖 `coverage_pending`。发现与同步失败保留本机历史。

手机向 `catalog` 服务发送 `POST /page` 时逐页携带 `minimumCoverage`。镜像落后时返回 `complete: false`、`missingScopes` 和 `data.preserved: true`。保留上次完整视图，直到新镜像覆盖已读位置。目录响应和变更事件只含索引或提示。

## 正文

桌面预取用 `prefetch: true`，只在内存暂存至多两页候选文本，12 秒内可复用。单独悬停不会登记关注或写入磁盘。正式打开校验命中或建立本机转发的实时订阅后，才可复用授权页。活跃订阅期间持续跟进，最后一个订阅断开后开始计时。移动端直读写入端时同样请求 `cachePage`，仅持久化 `replicaSeal` 以内的已完成文本。

新节点只合并目录，不批量拉取远端正文。重启时仅恢复本机写入端需要核对的封口。远端会话实际读取后，本进程最多跟进最近 24 个会话的最新已完成回复，最后一次读取 5 分钟后停止跟进。历史页只在请求指定游标时加载，重连仅允许重试近期请求过的缺口。停止跟进不会删除旧页。`localOnly` 探测、命令列表和其他节点的复制请求不延长跟进时间。

本机网关转发普通打开请求时附带 `cachePage: true`。写入端确认 `session.replicate` 权限后返回 `replicaSeal`。接收端核对会话、写入代次、封口和本机权限，再将同一次响应中的已完成文本写入副本。未获复制权限仍可按读取权限展示在线内容。单次打开不会自动追到历史末尾。若来源离线，其他有权提供该页的节点或本机已有副本仍可用于阅读，未复制的正文需要等待来源恢复。

桌面首次打开远端会话时，可在正常读取写入实例的同时，向本机请求 `POST /session/open`，传入 `{sid, localOnly: true, allowReplica: true}`。这次读取只使用本机已验证的正文页，沿已有分页游标向前补足首屏，遇到缺页立即停止。未命中时不访问写入实例、不启动补页。副本只用于展示，无法证明实时状态或替代完整消息页的校验信息。

写入实例返回首页 `pageDigest`。复用完整页时传 `knownContentRevision`、`knownWriterEpoch` 和 `knownPageDigest`。三者匹配时返回 `unchanged: true` 和空 `page`，同时更新实时状态、事件位置和分页游标。流式正文变化或写入实例换代后重新返回完整页。旧客户端只传版本号时沿用原有协议。传入 `limit` 的首页在来源离线时也会拼接本机已有的前序页，避免临时展示的正文被单个增量页覆盖。节点间 `sealedOnly` 复制仍逐页校验和传输。

`body-pages.ts` 借助现有 `session` 服务的 `POST /open` 交换已封口正文。目录中的 `lastSettledTurn` 标识已完成的最终助理消息（排除未完成、`tool-calls`、运行中工具及错误消息）。写入端在携带 `messageID` 的完成事件上直接推进封口并记为已核对；在省略 `messageID` 的真实完成事件（如 `session.execution.succeeded`）、上游扫描发现更新或旧库升级缺少 `catalog_seal_state` 记录时，仅对该会话执行有界尾页检查（`limit: 2`）并在封口推进时递增 `contentRevision` 发布到目录，不逐事件全扫。`catalog_seal_state` 持久化核对进度与 `dirty_seq`，避免重复扫描并处理并发续轮与重启恢复。正文走独立的认证请求，Folio 目录分区只同步索引。纯控制客户端不启动后台复制。

| 方向 | 请求 | 返回 |
| --- | --- | --- |
| 存储节点 → 声明 `bodyReplica: 1` 的来源 | `{sid, writerEpoch, seal, before?, after?, sealedOnly: true}` | `{sid, writerEpoch, seal, before, next, page, digest}`。每条消息只含 `id`、`role`、`text`。来源检查 `session.read` 和 `session.replicate`，显式授权需包含两者 |
| 客户端 → 存储节点 | `{sid, before?, allowReplica: true}` | 副本页含 `readOnly: true`、`executionAvailable: false`、`eventCut: null` 和 `bodyCoverage`。缺页返回 503，`error.details.bodyCoverage` 说明等待位置 |

`catalog_body_page` 以空间、会话、写入代次、封口消息和分页位置隔离。事务同时写入已校验页和首页的下一个缺口。`bodyCoverage` 返回 `writerEpoch`、`coveredThroughTurn`、`targetTurn`、`missingBefore`、`complete` 和 `waiting`。`coveredThroughTurn` 与 `targetTurn` 一致表示已跟上最新回复，`complete` 还要求没有更早的缺页。旧 `storeReplica` 整体副本仍可读。撤销或删除优先于本机命中。后台更新沿用目录通知，无独立轮询。

声明 `bodyHints: 1` 的来源支持增量衔接。接收端用同一写入代次的上一条已校验封口消息计算 `after` 摘要，包含消息 ID、角色和文本。来源遇到摘要相同的消息后，只发送其后的内容。`catalog_body_link` 在页提交事务中连接旧页并继承尚未补齐的游标。边界正好落在两页之间时，来源可返回空增量和衔接游标。旧端和摘要不一致的历史仍按常规分页取得。

存储节点在提交后向独立 Folio 分区 `catalog:<spaceId>:body` 写入该来源和会话的最新覆盖提示。提示仅含写入代次、封口 ID、页位置摘要和完整标志，不参与目录准入。`catalog_body_source` 保存会话对应的来源引用，重启时按缺口查询。来源重连时只唤醒其关联的会话，具体覆盖与授权仍在请求前核对。无关分区同步和无关设备上线不会触发正文重试。

后台最多并发两个会话，每个来源实例同时处理一条后台请求。多个合格来源按 `network.estimate` 的接收方向成本排序，估计包含建连、往返、排队与按 64 KiB 估算的传输时间。缺少估计时保留原执行端优先顺序。前台按需读取与后台复用同一缺页的在途请求。

## 执行

`POST /command` 转发前在 `catalog_command_receipt` 持久记录命令标识、请求摘要和原执行目标。结果未知期间重复调用保持 `pending`。`POST /receipt` 按原实例、资源、命令和写入代次核对。路由变化不会触发再次派发。原生输入恢复只处理本实例的回执。

## 验证入口

`mirror-join.test.ts` 覆盖 YR03、YR04、YR07 和 YR08。`catalog.test.ts` 覆盖 YR07、YR09。`../mirror-join.integration.test.ts` 运行真实 Tandem 和 Folio 的加入、重启与离线转供。`packages/nsh/swarm-catalog-client.test.ts` 覆盖 YR07、YR08、YR09。原生测试环境变量见仓库 `docs/specs/swarm/07-temporal-tdd.md`。

YR08、YR09 默认分别运行 32 个种子。设置 `YURI_SWARM_NIGHTLY=1` 后分别运行 0–999，覆盖不同读位置、落后距离、断线顺序、写入代次和回执归属。
