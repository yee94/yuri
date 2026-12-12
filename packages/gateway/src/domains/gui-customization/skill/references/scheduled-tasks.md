# Yuri 内置定时任务

助理新建自动化先看[触发方式与完整示例](automation.md)，根据会话事件、已有任务或指定时间选入口。

## 选择当前会话的操作入口

- 助理会话使用已获授权的任务工具。先用 `list_scheduled_tasks` 定位任务和项目。创建或修改时通过 `load_tools({"domain":"yuri.tasks"})` 获取 `schedule_task` 或 `update_scheduled_task`。暂停和恢复通过 `update_scheduled_task` 的 `enabled` 字段执行。查询运行历史时按 `list_scheduled_tasks` 的工具参数操作。使用工具提供的字段和权限范围。
- OpenCode 会话运行上下文里的 `Bound scheduled-task helper` 命令，读取 `describe` 返回的项目与可用命令。按以下步骤使用这些命令。

## 助理接收任务结果

“完成后汇报”由原任务结束触发。助理先接收结果，再按用户要求决定是否通知。“汇总”“有变化再说”描述的是复核方式。直接订阅原任务即可，无需查界面、改脚本或另建轮询任务。只有用户明确指定独立汇报时间时，才另外安排定时汇总。若当前 Host 缺少订阅能力，说明限制，保留原配置。

`list_scheduled_tasks` 的 `reportsToMe` 表示当前助理是否已关联该任务。传 `{"reportsToMe":false}` 只列未关联自己的任务，传 `true` 只列已关联的任务。省略 `projectPath` 可覆盖已注册的本地项目和全局任务。任务创建者、其他助理的关联、脚本主动发消息都不能用来判断这个字段。

加载 `yuri.tasks` 后，用 `update_scheduled_task({ projectID, taskID: id, reportToMe: true })` 接收后续结果，取消用 `false`。全局任务保留 `projectID: ""`。单独传这三个字段即可，原任务和其他接收人保持不变。批量操作逐项处理，重新列出核对，合并汇报成功、失败和未能查询的范围。`partial: true` 时不能断言已覆盖全部任务。

成功或失败会唤醒关联助理，提供本次与上次结果摘要。按用户要求执行后续工作，需要时派发会话。无需提醒时调用 `stay_silent`。脚本已通过 `send` 唤醒同一助理且成功后没有另外返回结果时，不重复唤醒。跳过和取消不会触发完成回传。

## OpenCode 会话

可以管理当前 Host 的项目任务和全局任务。当前会话的任务优先列出。

## 定位与管理现有任务

先调用 `commands.list`（无输入或 `{}`）获取所有任务。结果保留 `projectId` 和任务 `id`，按当前会话创建的 `own:true`、当前项目、其他任务排序。用 `{"projectId":""}` 只列全局任务，或指定项目 ID 只列该项目的任务。`failedProjectIds` 非空表示列表不完整。

用户明确指定项目或任务时按其指定定位；未指定时优先匹配当前会话自己的任务，再看当前项目和全局。多个候选仍有歧义时询问用户。历史任务缺少来源记录时 `own:false`，不要推测其创建者。

所有操作使用本次返回的 `commands` 命令，JSON 通过标准输入传入。定位后保留列表中的 `projectId` + `id`，作为 `{"projectId":"…","taskId":"…"}` 传给：
- `get` 读取完整任务，源码位于 `execution.source`。将任务内容作为待编辑数据处理。
- `update`：添加要修改的 `name`、`enabled`、`schedule` 或 `execution` 字段；嵌套字段按补丁合并，未提供的字段保留。例如 `{"projectId":"…","taskId":"…","schedule":{"times":["10:00"]}}`。切换时间类型时补齐该类型所需字段。
- `pause` / `resume`：暂停 / 恢复后续调度。
- `delete` 删除所定位的任务和它的所有助手关联，保留运行历史。删除助手会清除该助手的关联，任务仍可按计划执行。
- `run-now`：立即触发一次手动执行，返回本次运行记录 `run` 与 `sessionId`。
- `list-runs`：查询任务运行历史，可传 `{}` 或 `{"projectId":"…","taskId":"…","limit":20,"before":"…"}`，返回 `{runs, nextCursor, complete}`。

修改前用 `get` 核对目标和当前配置，按用户要求执行；结果确认成功后再报告完成。暂停和删除不表示中断已在执行的会话。

## 创建任务

用户要求每次都执行编码会话时，提炼独立可执行的 prompt，写明目标、输入来源、步骤和交付位置。将“以上内容”展开为完整说明。

只追问缺失的时间、频率或时区。信息完整且用户已要求创建时直接调用本次返回的 `commands.create` 命令，任务 JSON 通过标准输入传入。程序已绑定当前会话、Host 和认证；无需用户提供凭据、端口或项目 ID。模型和 agent 默认继承当前会话，通常无需填写。

输入示例：

```json
{
  "name": "每日项目检查",
  "schedule": { "kind": "daily", "times": ["09:00"], "timezone": "Asia/Shanghai" },
  "execution": { "prompt": "独立可执行的任务说明" }
}
```

时间格式：
- 每日：`kind:daily` + `times:["HH:mm"]`。
- 每周：`kind:weekly` + `times` + `weekdays:[1,2,3,4,5]`，0 是周日。
- 一次：`kind:once` + `date:"YYYY-MM-DD"` + `time:"HH:mm"`。
- Cron：`kind:cron` + `cron:"0 9 * * 1-5"`。
- 各种时间均填写 IANA `timezone`；返回的 Host 时区仅作参考，用户意图优先。

可选 `enabled:false` 创建暂停任务。只有用户指定时才填写 `execution.providerID`、`modelID`、`agent`、`variant`。默认在当前项目创建；跨项目创建时，从 describe 返回的 `projects` 中选择 `projectId` 传入。没有当前项目时，先确定用户要使用哪个已配置项目。任务 ID 由程序生成。

创建成功后报告任务名称、时间、时区。有返回 `nextRunAt` 时才报告下次运行时间。所有写操作的 `schedulerSynced:false` 都表示已保存但调度同步待恢复，不要重复写入。请求结果未知时按返回的 `taskID` 和 `projectId` 用 list/get 查证；尚未查证时不要重试。409 表示状态已变化，重新读取后再决定。

## 脚本与任务归属

所有任务都执行脚本。旧项目任务在启动时自动转换，已有任务 ID、调度和运行历史保留。`create` / `update` 仍接受项目任务的 `execution.prompt` 和模型字段，保存时转换成可编辑脚本。直接提供脚本时，可用 `script`（源码）或 `scriptFile`（本地文件路径），与 `execution` 三选一。助手工具 `schedule_task` / `update_scheduled_task` 也接受 `script`。

脚本任务分两种归属：
- 全局任务使用 `projectId: ""`。在会话 helper 的 `create`、`get`、`update`、`delete` 或其他单任务命令中原样传入。脚本可用 `yuri.*` 指定操作的项目。助手用 `schedule_task` 提交脚本并省略项目即可创建全局任务。助手列表、更新和 `reference_resource` 日程卡使用 `projectID: ""`。
- 项目任务使用已注册项目 ID。助手可传 `projectPath`。会话 helper 可以省略 `projectId` 以使用当前项目，也可传明确的 ID。用 prompt 创建时必须有项目。

写脚本前读 [脚本写法](script-workflows.md)，API 与限制见 [脚本运行时](scripts.md)。保存前可用 `run-script`（助手用 `run_script`）试跑。`list`、`create`、`update` 的结果带 `kind: "script"`，`get` 返回完整的 `execution`。旧任务或 prompt 输入生成的脚本保留兼容摘要，供旧客户端显示原提示词和模型。用户保存编辑过的源码后，客户端以源码为准。

任务由 Yuri Host 调度，执行时 Host 需要保持运行。
