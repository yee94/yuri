# Yuri 脚本运行时

脚本是一段在 Yuri Host 内沙箱里运行的 JS，通过 `yuri.*` 调用项目、会话、助手、定时任务等能力。同一份脚本可以立即运行一次，也可以保存为定时任务。写脚本前先读 [脚本写法](script-workflows.md)。

## 入口

| 场景 | 入口 |
|---|---|
| 助手会话立即运行 | 先 `load_tools({"domain":"yuri.tasks"})`，再调用 `run_script({ source, name?, wait? })` |
| OpenCode 会话立即运行 | 绑定 helper 的 `run-script` 命令（见下） |
| 保存为定时任务 | 助手：`schedule_task` / `update_scheduled_task` 的 `script`；会话：helper 的 `create` / `update`；脚本内：`yuri.tasks.create` |

`run-script`：源码从标准输入（原样 JS，不是 JSON）读取，或把文件路径作为第一个参数。`--no-wait` 只启动并返回 `runId`，`--name <名称>` 设置运行记录名。输出 `{ runId, status, result, error?, skipReason?, logs, calls, trace }`，`trace` 只含最后几条调用。
`create` / `update` 的 JSON 输入用 `script`（源码字符串）或 `scriptFile`（本地文件路径，由 helper 读取）代替 `execution`，两者不能同时给。
助手的 `run_script` 返回同样的摘要。`wait` 默认 `true`，等运行结束，没有固定超时。

## 运行模型

- 引擎是 QuickJS（WASM）。每次运行创建全新的运行时，结束即销毁，运行之间不共享任何 JS 状态，需要跨次保留的数据只能放 `run.state`。
- 顶层可以 `await`，可以 `return` 一个 JSON 值作为结果。
- 宿主与脚本之间只传 JSON：参数和返回值都是纯数据，没有对象句柄，函数、`undefined`、`Date` 不会原样往返。
- 没有文件、网络、进程、定时器（`setTimeout` 等）、`require` / `import`。需要这些能力时交给会话（`yuri.sessions.create`）或 `yuri.web.search`。
- 位置参数末尾的可选参数直接省略，不要传 `undefined`（数组里的 `undefined` 会变成 `null`，被当作无效参数）。选项对象里值为 `undefined` 的键会被丢弃，没有问题。
- 选项对象只接受文档列出的键，拼错键名（例如 `traget`）会报 `validation_error`，不会被忽略。

## 全局对象

| 名称 | 说明 |
|---|---|
| `yuri` | 下文的全部 API，加上纯函数的 `yuri.links.*` |
| `run.id` / `run.trigger` / `run.caller` | 本次运行信息。`trigger` 为 `manual`、`scheduled`、`event`、`adhoc`；`caller` 为 `{ kind: 'user' }`、`{ kind: 'assistant', assistantID }`、`{ kind: 'session', sessionID }` |
| `run.event` | 助理触发器事件 `{ source, name, id, at, data, truncated? }`；非事件运行时为 `null`（试运行可传入模拟事件） |
| `run.assistantId` | 助理触发器所属助理的 ID；其他运行为 `null` |
| `run.scheduledAt` | 定时触发的计划时间；其他触发为开始时间（毫秒时间戳） |
| `run.lastRun` | 同一任务上一次真正执行的运行 `{ at, status }`；无任务或首次为 `null`。因 `overlap` 被跳过的运行不计入 |
| `run.state` | 任务专属、跨运行持久化的 JSON 对象。可整体赋值或修改属性；序列化后 ≤ 64 KB；运行成功或 `skip` 后写回，失败不写回。`adhoc` 运行为空对象且不持久化 |
| `run.skip(reason)` | 立即结束本次运行，状态记为 `skipped`，记录原因。即使被 `try/catch` 捕获，宿主也会终止脚本 |
| `console.log/info/warn/error` | 写入运行日志 |
| `YuriError` | 宿主调用失败时抛出，带 `code` 和 `message` |

## 限制

| 项 | 规则 |
|---|---|
| 内存 | 每次运行 64 MB，栈 1 MB |
| CPU | 只计脚本自身执行时间，累计 ≤ 10 秒（`cpu_limit`）；任何一次连续执行片段超过 200 ms 会立刻中止（`cpu_slice_exceeded`）。等待宿主调用（会话、助手回合）不计时，也没有截止时间 |
| 调用次数 | 每次运行最多 500 次 `yuri.*` 调用（`call_limit`，即使被 `catch` 也会使运行失败） |
| 输出 | 结果 ≤ 256 KB；日志 ≤ 1000 行 / 256 KB，超出截断；单条调用记录的参数和结果摘要各 ≤ 2 KB |
| 并发 | 同一任务上一次运行未结束时，定时触发被跳过（`skipped`，原因 `overlap`）；手动运行返回 409。不同任务和 `adhoc` 运行可并发 |
| 重启 | 未结束的运行在 Host 启动时标记为 `error`（`interrupted`），不会重放 |
| 取消 | 取消会中止进行中的宿主调用，状态为 `cancelled`；已经完成的外部副作用不回滚 |

脚本在 Host 主线程执行，同步长循环和大数组的整体处理会触发 200 ms 片段限制。大批量数据的筛选与总结交给会话或助手。

## 错误码

脚本层：`script_error`（普通异常）、`syntax_error`、`cpu_limit`、`cpu_slice_exceeded`、`memory_limit`、`call_limit`、`result_too_large`、`result_not_serializable`、`state_too_large`、`invalid_state`（`run.state` 不是 JSON 对象）、`script_stalled`（`await` 了永远不会落定的 Promise）、`internal_error`。

`yuri.*` 调用失败抛出的 `YuriError.code` 沿用现有错误码：`validation_error`、`project_not_found`、`not_found`、`remote_unavailable`、`remote_target_mismatch`、`model_unavailable`、`workspace_forbidden`、`conflict`、`cancelled`、`unknown_method`、`upstream_error` 等。运行记录里的错误带行号 `error.line`，行号与脚本源码一致。

## 触发、状态与跳过

- `adhoc`：未保存为任务的一次提交（`run_script`、`run-script`、HTTP）。不读写 `run.state`。
- `manual`：对已保存任务点「立即运行」。
- `scheduled`：到点触发。`once` 调度的任务就是一次性定时任务。
- 状态：`running`、`success`、`error`、`skipped`、`cancelled`。`skipped` 来自 `run.skip(reason)` 或 `overlap`。

## 来源标记

由 Host 根据运行上下文写入，脚本参数不能指定或覆盖：

- 所有脚本运行（`scheduled` / `manual` / `event` / `adhoc`）里 `yuri.sessions.create` 新建的会话默认都不出现在侧边栏与外层任务视图，算作系统会话，不触发项目 review；定时任务与助理触发器的默认标题带 `[Scheduled]` 与时间。
- 需要让会话出现在外层会话列表与任务视图时，统一传 `visible: true`（保留来源标记，定时/触发器默认标题不加 `[Scheduled]` 前缀，且自动智能标题刷新不会覆盖脚本设置的 `title`；`adhoc` 助手调用按助手派发会话展示）。
- `reuse` 续写已有会话时不改它的来源和标题。
- `yuri.assistants.send` 发出的消息会注明来自脚本或哪个定时任务，助手据此区分「脚本触发」与「用户本人发言」。

## API

所有方法返回 Promise，参数和结果都是 JSON。`target` 为 `{ hubId, hostId, instanceId }`，从 `yuri.hosts.list()` 获得；缺失表示本机，格式错误直接失败，不会回落到本机。分页统一为 `{ items, nextCursor }`。`assistant` 参数接受助手 ID 或准确的显示名，重名时报错要求用 ID。

### yuri.projects

- `list({ target?, query? })` → `{ projects: [{ id, path, paths?, label?, hostName?, target? }], failed, complete }`
- `add({ path | paths, primaryPath?, label?, target? })` → `{ project, created }`。带 `target` 时只接受单个 `path`
- `update(projectId, { label?, paths?, addPath?, removePath?, primaryPath? })` → `{ project, updated }`
- `remove(projectId)` → `{ projectId, removed }`，只取消注册，不删文件和会话

### yuri.sessions

- `list({ project?, directory?, query?, status?, settled?, limit?, cursor?, target? })` → `{ items: [{ sessionID, title, directory, updatedAt, status, settled, pinned, archivedAt, target? }], nextCursor }`。从目标 Host 索引读取，带 `target` 的行保留机器坐标。索引仅覆盖可见会话，Host 已归档的会话可从可见索引移除。支持 `running` / `idle` 和 `settled` 布尔过滤，`failed` 返回 `unsupported`。`limit` 1–100，默认 20
- `active({ directory?, target? })` → `{ items }` 正在运行的会话
- `read(sessionID, { limit?, before?, target? })` 读取消息，`limit` 1–50，默认 20
- `changes(sessionID, { target? })` 会话改动的文件摘要
- `create({ project | directory, prompt?, title?, model?, agent?, variant?, branch?, reuse?, reuseFallback?, reportTo?, wait?, failOnError?, visible?, target? })`
  - 返回 `{ sessionID, directory, title?, messageID?, reused, status, target?, reportTo?, watchError? }`；`wait: true` 时等会话结束，成功返回 `status: 'idle'` 和 `outputSummary?`，失败默认直接抛 `YuriError('session_failed')`（仅在需要自行检查失败对象时才传 `failOnError: false`）
  - `visible`（可选布尔，默认 `false`）：控制新建会话是否出现在外层会话列表与任务视图。所有脚本运行默认隐藏，需要用户在外层直接查看和跟进的会话（如按 Issue 编号自动修复）传 `visible: true` 并搭配明确的 `title`。当 `project` 为多目录工作区（`ws_*`）时自动绑定 `workspaceId`
  - `model` 是 `'provider/model'` 或 `{ providerID, modelID, variant? }`（可直接传 `models.match` 的结果）；显式顶层 `variant` 优先于 `model.variant`
  - `reuse: sessionID` 续写已有会话，必须带 `prompt`，不能与 `branch` 同用；`wait` 也必须带 `prompt`
  - `reuseFallback: true` 允许无 prompt 地复用已验证的会话，并要求指定项目或目录。会话已不存在时新建；本机也可在旧会话无法验证时新建。远程验证失败时直接报错，只有明确的会话不存在才允许在该远程机器上新建
  - `reportTo: assistant`：会话结束后结果交给该助手（失败时返回 `watchError`，会话已在运行）
  - 不写 `model` 时由运行会话的那台机器决定默认模型
- `prompt(sessionID, text, { wait?, failOnError?, target?, model?, agent? })` 向已有会话追加消息，`wait` 默认 `false`。可指定会话模型和 agent。`wait: true` 时失败默认抛 `session_failed`（传 `failOnError: false` 返回失败对象）
- `command(sessionID, { name, arguments? }, { wait?, failOnError?, target? })` 在会话运行命令，`arguments` 是文本。`wait: true` 等待本次命令执行结束，失败默认抛 `session_failed`
- `wait(sessionID, { failOnError?, target? })` → `{ sessionID, status: 'idle', outputSummary? }`，没有固定超时；会话失败默认抛 `session_failed`（传 `failOnError: false` 返回 `{ status: 'failed', error }`）
- `stop` / `archive` / `unarchive` / `remove(sessionID, { target? })`
- `fork(sessionID, { messageID?, target? })`
- `update(sessionID, { title?, pinned?, target? })`
- `settle(sessionID, { target? })` / `unsettle(sessionID, { target? })` 修改目标 Host 的任务视图状态
- `import({ directory, messages | events, title?, source?, sourceId?, registerProject? }, { target? })` 导入历史对话，目标机器校验目录和注册项目。格式见 [Session import](history-import.md)
- `watch(sessionID, assistant, { target? })` 让助手跟进已有会话的结果
- `watchProject(projectId, assistant, { enabled, instructions?, qaModel?, fixerModel? })` 让助手跟进项目内所有会话；`enabled: true` 时必须带 `instructions`

### yuri.assistants

- `list()` → `{ items, nextCursor }`；`get(assistant)`
- `create({ name, model?, defaultPrompt? })`；`model` 是 `'provider/model'` 或 `{ providerID, modelID, variant? }`，缺省用默认模型
- `update(assistant, { name?, defaultPrompt?, model?, agent?, variant?, mode?, workspacePath?, pinned? })`；`mode` 为 `continuous` / `stateless`
- `remove(assistant)` 删除助手及其聊天记录和记忆，不删除定时任务本身，只移除关联
- `send(assistant, message, { wait? })` 发一条可执行的消息（≤ 20000 字符）。`wait` 默认 `true`，等这一回合结束，返回 `{ replied, text?, failed? }`；`wait: false` 返回 `{ queued: true, turnID }`
- `resetMemory(assistant)` 清空记忆（聊天记录保留）；`clearHistory(assistant)` 清空聊天记录
- `searchMemory(assistant, { query?, from?, to?, limit?, cursor? })`；`readMemory(assistant, messageID, { offset?, maxChars? })`

### yuri.tasks

- `list({ project?, query? })` → `{ items: [{ projectId, task }], nextCursor }`；不带 `project` 列出全部。`get(taskId)`
- `create({ name, schedule, script | execution, project?, enabled? })` 创建脚本任务。省略 `project` 可创建全局脚本任务。旧 prompt 样式的 `execution` 需要 `project`，保存时转换为脚本。`enabled` 默认 `true`
- `update(taskId, { name?, schedule?, script | execution, enabled? })`
- `pause(taskId)` / `resume(taskId)` / `remove(taskId)`。删除任务时清理助手关联，保留运行历史
- `runNow(taskId)`；任务已在运行时抛 `conflict`
- `runs({ taskId?, limit?, cursor? })` → `{ items, nextCursor }`，`limit` 1–200

`schedule` 格式与 [Scheduled tasks](scheduled-tasks.md#创建任务) 相同：`{ kind: 'daily', times: ['09:00'], timezone }`、`weekly` 加 `weekdays`、`once` 用 `date` + `time`、`cron` 用 `cron`。

### yuri.triggers

助理挂载的 Code Mode 事件触发器（在助理设置「自动化」中管理）：

- `list(assistant)` → `{ items, nextCursor }`
- `get(assistant, triggerId)`
- `create(assistant, { name, kind?, config?, source, enabled?, once?, overlap? })`：`kind` 默认 `'session.settled'`，`config` 为 `{ projectId?, directory?, sessionId?, status?: 'complete'|'error'|'cancelled'|'any', includeSystemSessions? }`；`once: true` 触发一次后自动停用；`overlap` 为 `'queue'`（默认）或 `'skip'`
- `update(assistant, triggerId, patch)` / `remove(assistant, triggerId)`
- `runs(assistant, triggerId, { limit? }?)` → `{ items, nextCursor }`

### yuri.models

- `list({ target?, directory? })` → `{ models: [{ providerID, modelID, name, providerName, acceptsImages }], catalogAvailable, preferences }`。`preferences` 为 `{ defaultModel, favoriteModels, recentModels }`。带 `target` 时读取该机器的偏好，只保留目录中可用的模型
- `match(query, { target? })` 按关键词模糊匹配当前最贴合的可用模型（同时兼容 `providerID/modelID`、`modelID`、`name` 显示名与 provider 名，忽略大小写和分隔符），返回 `{ providerID, modelID, variant? }`，可直接传给 `sessions.create({ model })`。`query` 支持单个字符串（如 `'auto deepseek flash'`、`'claude sonnet 5'`）或字符串数组按优先级兜底（如 `['auto deepseek flash', 'deepseek flash']`）。全部未命中或目录不可用时抛 `model_unavailable`；不指定模型时直接省略 `model` 即可使用默认模型
- `pick(candidates, { target? })` 按精确 `'provider/model'` 列表按顺序选第一个可用模型（兼容保留）

### yuri.hosts

- `list()` → `{ hosts: [{ name, source?, target }], failed, complete }`，不含任何凭据

### yuri.fleet

在有 `full` 权限的目标机上，可直接调用以下方法。相对路径按 `cwd`、主机配置的默认工作目录、目标机用户主目录的顺序解析。具体限制见 [Fleet](fleet.md)。

- `read({ host, path, cwd?, offset?, limit? })` 返回 `text`，截断时用 `nextOffset` 从下一行继续读。
- `grep({ host, path, cwd?, pattern, include?, literal?, ignoreCase? })` 返回带文件名和行号的 `text` 和 `truncated`。默认用正则，`include` 是文件名通配符。
- `write({ host, path, cwd?, content })` 创建或覆盖文件，返回写入的 `bytes`。
- `edit({ host, path, cwd?, edits: [{ oldText, newText }] })` 一次替换多个唯一且互不重叠的文本块，返回 `replacements`。

`host` 可用机器 ID、别名、准确名称或本机 `self`。Fleet 按主机授权执行，不能用 `target` 代替 `host`。禁用的机器不可见。脚本无法自行指定调用者。

- `list()` 返回可见机器清单。`list({ host, directory? })` 读取目标主机在指定目录下的 `{ host, engines, models, defaultModel? }`。`engines` 包含终端及其可用状态，`models` 返回可直接用于委派的完整模型标识。旧主机可能只提供 OpenCode 模型。`openCodeCatalogUnavailable` 为真时，OpenCode 模型目录暂不可用。
- `exec({ host, command, cwd?, timeoutMs?, maxOutputBytes? })` 仅限 `full` 权限。检查 `ok`、`exitCode`、`timedOut` 和 `truncated` 再使用 `stdout`、`stderr`。超时范围 1,000–120,000 毫秒，每路输出限制 1,024–262,144 字节。
- `delegate({ host, task, mode?, engine?, images?, directory?, title?, model?, assistantId?, wait?, delegationId?, launchKey? })` 要求 `delegate` 或 `full` 权限。默认 `mode: 'coding-agent'`、`wait: 'sync'`。从目标主机的 `engines` 选可用终端，包含该机配置的 `acp-*`。指定 CLI 的 `engine` 时，`model` 填原生 ID 并保留前缀，省略则用 `__default__`。也可直接填完整标识，如 `model: 'yuri-cli-codex/__default__'`。CLI 不带 `variant`。检查 `status`，完成时读 `report.reply`。续派传 `delegationId`，省略终端和模型沿用原配置，传完整模型标识可切换终端，传原 OpenCode 模型可切回。重试同一次发起可复用 `launchKey`。
- 新建和续派均可传 `images: [{ mime, data }]`，仅限调用方明确提供的 PNG、JPEG、GIF、WebP 图片。`data` 为纯 Base64，每轮最多 8 张、解码后共 8 MiB。生成图保存在目标主机，`report.artifacts` 返回定位信息，取图方式见 `fleet.md`。
- 不指定 `engine` 时，编码委派的 `model` 接受 `provider/model` 或 `{ providerID, modelID, variant? }`。服务依次使用显式模型、目标主机默认模型、父会话或助理的模型。定时任务和用户临时脚本没有父模型，可以省略 `model` 使用目标主机的默认模型。三者都缺失时服务抛 `delegation_model_required`，此时用 `list({ host })` 查可用模型并显式指定。`mode: 'assistant'` 使用远端助理自己的配置，省略 `engine` 和 `model`。
- `wait: 'async'` 立即返回，用记录的 `id` 作为 `delegationId`。`status({ delegationId })` 返回 `{ delegation }`，`status({ limit? }?)` 返回 `{ delegations }`。`cancel(delegationId)` 返回 `{ delegation }`。脚本不会因异步委派结束而自动再次运行。

同一项目的同一定时任务可跨次查询、续派或取消自己的委派。不同项目、任务、助理触发器各自隔离。用户临时脚本仅本次运行可访问。带 `delegatedFrom` 的子会话不能通过脚本调用 Fleet，也不能创建、修改、恢复或启动脚本任务，或创建、修改触发器，违反时抛 `delegation_recursion_denied`。Fleet 调用参数和成功结果在调用轨迹里隐藏，仍须避免将敏感信息写入源码、日志、状态和运行结果。

### yuri.git

- `status({ project | directory, target? })` → 含 `isGitRepository`、`current`、`tracking`、`ahead`、`behind`、`files`、`isClean`
- `diff({ project | directory, path, staged?, context?, target? })` → `{ diff }`
- `diffSummary({ project | directory, staged?, target? })` → `{ files: [{ file, status, additions, deletions }], diffCount, hasDiffs }`

`project` 与 `directory` 二选一；`directory` 必须在已注册项目内。

### yuri.web 与 yuri.opencode

- `web.search(query, { providerID?, limit?, target?, directory? })`，`limit` 1–10；`web.providers({ target?, directory? })`
- `opencode.list(resource, { query?, limit?, offset?, target?, directory? })`，`resource` 为 `skills`、`agents`、`commands`、`mcp`、`references`；`opencode.readSkill(id, { offset?, maxChars?, target?, directory? })`
- `directory` 只在带 `target` 时可用

### yuri.plugins 与 yuri.api

- `await yuri.api.describe()` 返回当前 Host 的方法目录。查插件用 `await yuri.api.describe('plugins')`，也可传 `yuri.plugins`、完整命名空间或方法名。每项包含 `name`、`signature`、`description`、可选的 `inputSchema`、`remote` 和 `source`。
- `await yuri.plugins.<插件 ID>.<工具>(input)` 调已注册且启用的 Host 插件。ID 或工具名含点、连字符等字符时用方括号，如 `await yuri.plugins['team.tools']['read-item']({ id: '123' })`。
- 插件输入是 JSON 对象，结果是 JSON。所有插件调用只在当前 Host 执行。`input` 带 `target` 时抛 `remote_unsupported`。
- 插件停用、卸载或方法不存在时抛 `plugin_unavailable`。任务详情会提示静态引用中已知不可用的插件方法。动态属性和别名仍需在运行时处理失败。
- `sensitive` 插件仍把业务结果返回脚本，调用记录的结果显示 `[redacted]`。凭据由插件保管。脚本只应在返回值、日志和 `run.state` 中保留后续需要的非敏感字段。

### yuri.links

纯函数，返回 `yuri://` 深链字符串，格式见 [Deep links](deep-links.md)：`session(sessionID, { directory? })`、`newSession({ directory?, prompt?, project?, agent?, model? })`、`project(dirOrOpts)`、`host(hostId)`、`settings(section)`。

## 不提供的能力

- 主动唤醒用 `yuri.assistants.send`。订阅任务结果的助理也能处理 `return` 的业务结果。见[助理自动化](automation.md)。
- 沙箱没有直接文件、进程或网络访问。用 `yuri.sessions.create` 交给会话，或在获得 `full` 授权的主机上通过 `yuri.fleet.exec` 执行命令。
- SSH 配置、Relay 配对、配置同步不在脚本里开放，因为它们涉及凭据。
