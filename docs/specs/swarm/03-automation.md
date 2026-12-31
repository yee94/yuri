# Yuri Y7–Y9 · 事件消费、知识与用量

[总规格](../yuri-swarm.md) · 待实现。复用现有会话事件、自动化、委派和统计入口。所有日常功能随 Yuri 提供，无需另装采集插件、Runmark 服务或消息队列。

## Y7 · 可恢复的事件消费

每个会话写入实例负责自己产生的后台任务。宿主按消费类型登记处理函数，使用[通用事件订阅](../../../packages/gateway/src/core/event-bus.ts#L99) 唤醒，另存与业务提交绑定的消费位置。不能用进程内订阅位置或 [本机自动化锁](../../../packages/gateway/src/domains/automation/owner.ts#L34) 证明跨设备任务完成。

```text
SourceEvent = { instance, runtimeId, sid, writerEpoch, eventSeq,
                turnId, inputRevision, cause, origin }
JobKey = (spaceId, sid, settledTurnRange, inputRevision, consumer, recipeVersion)
Job = { jobId, key, state, writerEpoch, attempt, worker?, expiresAt?,
        inputRef, expectedEntityVersions, nextRetry?, receipt? }
Result = { jobId, writerEpoch, attempt, inputRevision, expectedEntityVersions,
           resultDigest, proposedChanges }
```

| 记录 | 约束 |
| --- | --- |
| `consumer_cursor` | 每个来源、事件代次和消费者持久记录连续受理位置。不能跨来源比较事件序号 |
| `job` | `JobKey` 唯一。内容引用受限且有期限，任务公告不包含正文。来源迁移保留原任务 ID |
| `attempt` | `(jobId, attempt)` 唯一。保存目标、租约、取消标记、模型请求 ID 和已知交付阶段 |
| `result` | `jobId` 唯一。接受结果、业务更新、完成位置和待同步变化在来源端同一事务落盘 |

回合完成事件只用于唤醒。来源重新检查消息、工具结果和最终状态是否落盘，再登记任务与受理位置。事件缺口、重启或日志裁剪时，以已完成回合、业务修订和消费位置补录。连续区间只合并尚未派发的任务，不能跳过失败区间。目录同步、旧历史导入、系统生成的辅助会话与任务回放不再次触发自动提炼。主动补账须指定范围与用途。总结、事项、记忆、建议、通知各自记录进度。

### 任务调用协议

| 操作 | 方向 | 关键语义 |
| --- | --- | --- |
| `worker.offer` | 执行者 → 已授权目录 | 支持的任务版本、资源和并发余量，短期租约。手机默认不发布 |
| `job.assign` | 来源 → 执行者 | `jobId, writerEpoch, attempt, grant, inputRef, expiresAt`。来源先在事务中选择唯一有效尝试，执行者按尝试持久去重 |
| `job.input` | 执行者 → 来源 | 按引用、输入修订和范围读取必要片段。过期或已撤权拒绝，不下发通用文件权限 |
| `job.renew` | 执行者 → 来源 | 校验当前写入代次、尝试和执行者。由来源时钟决定有效期，执行者不能自行延期 |
| `job.cancel` | 来源 → 执行者 | 先在来源作废尝试，再通知停止。迟到结果不得提交 |
| `job.submit` | 执行者 → 来源 | 只提交 `Result`。来源验证租约、输入修订、目标授权、实体修订和人工锁，按业务 schema 校验后发布 |
| `job.receipt` | 双向查询原受理者 | 返回 `not_started / running / accepted / rejected / unknown`，附尝试与已存结果摘要，禁止猜测成功 |

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> leased: 事务认领
    leased --> committed: 有效提交
    leased --> retry_wait: 确认未执行或安全可重试
    retry_wait --> pending: 到期且仍有效
    leased --> needs_review: 外部结果不确定
    needs_review --> committed: 核实有效结果
    needs_review --> pending: 核实未执行
    pending --> cancelled: 用户取消
    leased --> cancelled: 撤权或取消
    leased --> superseded: 输入已变更
```

同一已接受结果重交时直接返回旧回执，摘要不同则报冲突。失联执行者停止发起新调用，暂存计算结果等待核验。来源重新上线后先核对外部调用状态，再决定改派或进入待核对。未知付费、外发或文件写入不能自动重发。使用 [Fleet 的启动去重](../../../packages/gateway/src/domains/remote-delegation/service.ts#L1343)，不把 `full` 默认授予后台执行者。只保证一份逻辑结果生效，不承诺网络分区期间模型永远只计算一次。

**来源休眠的边界。** 尚未交给执行者的单源内容不可用时等待来源。若项目明确允许来源离线后继续，需要在离线前保存限期加密输入并选择可用的排他认领服务。不能同时启用来源分派与独立队列。Folio 的并发版本合并不得用于抢锁。定时触发以 `taskId + scheduleRevision + scheduledInstant` 标识逻辑运行，由一个有权实例受理，其他节点同步定义和结果，不各自启动同一计划。

## Y8 · 共享记忆、事项与工作总结

稳定全局 ID 独立于机器、目录和显示名。每种数据有独立的权限、消费位置和分区。项目可限制哪些内容可提炼、可离机和可托管。沿用[联系人私有记忆](../../../packages/gateway/src/domains/assistants/memory.ts#L40)的原范围，明确选中的长期事实才进入共享集合。

```text
Memory = { id, scope: account | projectId, agentKey?, kind, body, revision,
           sources: [{ sid, messageId, inputRevision }], forgottenRevision? }
Matter = { id, projectId, title, progress, status, lockedFields,
           links: [{ sid, turnId }], revision, historyRefs }
Summary = { id, sid, range, inputRevision, recipeVersion, conclusions,
            remaining, evidenceRefs, status }
```

- `knowledge.list` 按账号、项目和实际 Agent 权限返回短索引、版本和来源引用。`knowledge.read` 按需取正文，再次校验权限。搜索不得泄漏无权读取的标题、命中片段或数量。点击证据按 Y2 路由到原始会话，引用本身不复制消息。
- `knowledge.mutate` 携带 `operationId, expectedRevision, patch, origin`。人工修订优先于过期自动结果。并发修改不同字段合并，矛盾正文保留分支并暂缓自动采用。事项关联按稳定引用去重，锁定字段只能由有权用户变更。状态变化追加带来源的历史事件。
- 遗忘优先于并发编辑，删除本地正文、冲突副本、搜索与召回缓存，撤销相关旧任务。保留必要删除标识、修订与来源屏障，离线旧记录和同一批历史重新提炼不得复活。只有看到遗忘修订后的明确恢复才能重新建立。按存储政策单独报告旧快照、备份与离线设备清理进度。
- 会话回退、删除、权限收紧后，标记相关结果失效并按权限撤下。多来源事项保留其余有效依据，不删无关项目。新结果以同一 `jobId` 及实体预期版本落盘。跨分区按结果 ID 关联，依赖未齐时报告部分可用。
- 旧 Runmark 导入为用户选择的单向流程。按来源系统与记录 ID 保存映射和水位，先核对项目、Agent、来源与遗忘记录。去重失败的条目进入冲突清单。重复导入无副作用，不默认复制工具历史，不启动第二个自动提炼者。

## Y9 · 用量与费用

实际发起 Provider 调用的运行时是唯一计量来源。远端 HTTP 接入、Tandem 和手机都不解析模型计量协议。沿用 [用量查询维度](../../../packages/gateway/src/domains/ops/usage-analytics.ts#L232)，把本地消息补录与受管调用的来源明确分开。

| 数据 | 键与处理 |
| --- | --- |
| 本地调用明细 | `ledgerId, requestId, attemptId`。记录供应商调用 ID、项目、会话、回合、Agent、模型、用途、执行与连接节点、时间、结果和定价版本。发出前登记，回执后补全，不存提示词 |
| 共享用量桶 | `ledgerId, intervalStartUtc, intervalEndUtc, projectId, provider, model, agent, purpose, currency, priceVersion`。传递递增修订与绝对量，不传累加命令 |
| 独立回合索引 | `sid, turnId` 由会话写入者登记。跨模型、跨小时、跨节点按稳定 ID 去重。会话数不直接相加 |
| 统计切点 | `ledgerSet, coveredThroughByLedger, accountTimezone, priceVersion, exchangeRateVersion, unresolved`。节点离线时返回可用结果与缺少的来源 |

桶内保存输入、输出、推理、缓存读写、调用次数、错误和固定精度费用。根据提供方的包含关系规范化 Token，禁止重复相加。真实支付两笔费用应记两笔，未确认的尝试单列。相同桶取最新修订的整桶，旧版本重放不改变总额。账本换机交接原身份与去重位置，不重新发布已有历史。非整点时区按实际边界拆桶，跨日按账号时区处理。

历史补录先划定切换点和单一导入者，排除已关联受管回执的消息。无法核实名义同一调用的多个历史来源时单列待核对。时间区间、来源集合、连续进度和价格一致的所有设备必须返回相同结果。手机通过 `catalog` 服务读取聚合与覆盖范围。流量字节、用量、费用和 Provider 剩余额度分别展示。

验收见 [S12–S14](04-integration.md)，并与 Y6 真实流中断、目录切换和旧数据导入组合回归。
