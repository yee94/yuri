# Yuri Script Runtime（`yuri.*` JS API）Specification

> Status: `draft`
> Owner: `packages/gateway`（`src/domains/scripts/`，新建）
> Related: [Yuri Backend Gateway](yuri-backend-gateway.md)、`packages/gateway/src/domains/automation/scheduled-tasks.ts`

---

## 1. 目标与边界

在 Gateway 内提供一套隔离的 JS 运行时，脚本通过一份完整的 `yuri.*` API 操作 Yuri 的项目、会话、助手、定时任务等能力。

1. **一份 API**：`yuri.*` 覆盖目前助手工具、内置 `yuri` Skill helper、OpenCode 托管工具已开放的全部 Yuri 操作，直接调用 Gateway 内的 domain service，不经过助手回合或 HTTP 自调用。
2. **一种执行单元**：定时任务、一次性任务、助手或会话临时提交的批量操作，都是「脚本 + 触发方式」，共用同一个运行时、同一种运行记录。
3. **隔离**：脚本跑在 QuickJS（WASM）里，只能访问注入的 `yuri`、`run`、`console`，没有文件、网络、进程、定时器和模块加载。

不在本规格内：事件触发（会话结束、MCP 事件、Webhook 等）、脚本内直接调用 LLM、按读写等级划分权限、设置中可命名的模型预设（本规格先提供 `yuri.models.pick`）、NSH 界面实现细节（另见界面稿）。

---

## 2. 概念

| 概念 | 定义 |
|---|---|
| Script | 一段 JS 源码。顶层可以 `await`，可以 `return` 一个 JSON 值作为结果 |
| Run | 一次执行。记录触发方式、调用方、调用记录、日志、结果、运行时源码快照 |
| Trigger | `manual`（立即运行）、`scheduled`（定时）、`adhoc`（未保存为任务的一次性提交） |
| Caller | 发起方：`user`、`assistant:<id>`、`session:<id>`。只用于记录与展示，不参与权限判断 |
| Task | 持久化的 Script + 调度（沿用 `scheduled_task`），调度为 `once` 时即一次性定时任务 |

---

## 3. 运行时机制

### 3.1 引擎

- 依赖：`quickjs-emscripten-core` + `@jitl/quickjs-wasmfile-release-sync`（均 MIT，0.32.x）。使用 sync 变体，异步通过 Promise 桥接，不用 asyncify。
- WASM 模块在首次运行时懒加载，进程内复用；每个 Run 创建独立的 `QuickJSRuntime` + `QuickJSContext`，运行结束即 `dispose`，Run 之间不共享任何 JS 状态。
- 源码包裹为 `(async () => {<source>\n})()`，前缀与源码同处第 1 行，保证报错和调用记录的行号与用户源码一致。

### 3.2 宿主桥

- 宿主只向 guest 注入一个原生函数 `__yuriCall(name, argsJson)`，返回 Promise。
- guest 内的启动脚本按 API 清单（§5）生成 `yuri` 命名空间对象，每个方法序列化参数后调用 `__yuriCall`，再解析返回的 JSON。宿主与 guest 之间只传 JSON 字符串，不跨边界传递对象句柄。
- 启动脚本在每次调用前取 `new Error().stack` 解析出用户源码行号，随调用一起传给宿主，用于调用记录。
- 宿主按名称分发到 handler：`(args, ctx) => Promise<JsonValue>`。`ctx` 含 `runId`、`caller`、`signal`（取消）、`taskRef`。
- 每次 Promise 落定后调度 `runtime.executePendingJobs()` 推进 guest。

### 3.3 全局对象

| 名称 | 说明 |
|---|---|
| `yuri` | §5 的全部 API |
| `run.id` / `run.trigger` / `run.caller` | 本次运行信息 |
| `run.scheduledAt` | 定时触发的计划时间；其他触发为开始时间 |
| `run.lastRun` | 同一任务上一次运行 `{ at, status }`；无任务或首次为 `null` |
| `run.state` | 任务专属、跨运行持久化的 JSON 对象（序列化后 ≤ 64 KB），运行成功或 `skip` 后写回；失败不写回。`adhoc` 运行为空对象且不持久化 |
| `run.skip(reason)` | 结束本次运行，状态记为 `skipped` |
| `console.log/info/warn/error` | 写入运行日志 |

### 3.4 限制与失败语义

| 项 | 规则 |
|---|---|
| 内存 | 每个 Run 64 MB（`setMemoryLimit`），栈 1 MB（`setMaxStackSize`） |
| CPU | 只计 guest 自身执行时间（`evalCode` / `executePendingJobs` 内），累计上限 10 秒，由 interrupt handler 截断。单段连续执行（两次等待 `yuri.*` 调用之间）超过 200 ms 即终止，错误码 `cpu_slice_exceeded`，避免阻塞网关事件循环。等待宿主调用（助手回合、会话执行）不计时、不设截止时间 |
| 调用次数 | 每个 Run 最多 500 次 `yuri.*` 调用，防止死循环刷接口 |
| 输出 | 结果 ≤ 256 KB；日志 ≤ 1000 行 / 256 KB，超出截断并标注；单条调用记录的参数和结果摘要各 ≤ 2 KB |
| 抛错 | 宿主 handler 失败时，guest 侧 Promise 以 `YuriError { code, message }` 拒绝，脚本可 `try/catch`。未捕获的异常使 Run 失败，记录行号与消息 |
| 取消 | 用户或 API 取消 Run 时，中止进行中的宿主调用（传递 `signal`）并 `dispose` 上下文，状态记为 `cancelled`；已经完成的外部副作用不回滚 |
| 并发 | 同一任务上一次 Run 未结束时，定时触发跳过本次（记录为 `skipped`，原因 `overlap`）；手动运行返回 409。不同任务、`adhoc` Run 可并发 |
| 进程重启 | 未结束的 Run 在启动时标记为 `error`（`interrupted`），不重放 |

---

## 4. 入口

| 调用方 | 入口 |
|---|---|
| HTTP（NSH / Web UI） | `POST /api/yuri/scripts/run` `{ source, name? }`：立即运行一次，返回 `{ run }`；`?wait=1` 时等结束再返回。任务 CRUD 沿用现有 `/api/yuri/scheduled-tasks*` 与 `/api/projects/:id/scheduled-tasks*`，`execution` 新增脚本形态（§6） |
| 助手 | 新增 `run_script`（`{ source, name?, wait? }`，`wait` 默认 `true`，与 `schedule_task` / `update_scheduled_task` 同在 `yuri.tasks` 工具组，只读回合不可用）；`schedule_task` / `update_scheduled_task` 接受 `script`，与 `prompt` / 模型字段互斥。助手创建脚本任务仍需已注册项目 |
| 会话（`yuri` Skill） | helper 新增 `run-script`（源码来自标准输入原样 JS，或首个文件路径参数；`--no-wait`、`--name`）；`create` / `update` 的 JSON 接受 `script` 或 `scriptFile`（由 helper 读取），与 `execution` 互斥 |
| 取消 | `POST /api/yuri/scripts/runs/:runId/cancel` |

所有入口进入同一个 `ScriptRunner.start(...)`。一次性任务有两种：立即运行（`adhoc` / `manual`），或调度 `once` 的任务。

---

## 5. `yuri.*` API

来源：助手工具（A）、`yuri` Skill helper（S）、OpenCode 托管工具（M）三处已开放的全部操作，合并重复项后按 domain 归类；另补入少量界面已有、代理尚未开放的操作（标「新开放」）。handler 直接调用表中的 domain service，不经过助手回合或 HTTP 自调用。

### 5.1 通用约定

- 所有方法返回 Promise，参数与结果均为 JSON。
- 支持远程的方法接受 `target: { hubId, hostId, instanceId }`，语义与现有助手工具一致（`assign.ts` `parseExecutionTarget`）：缺失或格式错误时失败，绝不回落到本机。远程目标通过 `yuri.hosts.list()` 获得。
- 不写 `model` 时由运行会话的那台机器决定默认模型（项目默认 → 全局默认），与现有 `assign_session` 一致。
- 失败统一抛 `YuriError { code, message }`，`code` 沿用现有错误码（`validation_error`、`project_not_found`、`remote_unavailable` …）。
- 分页统一为 `{ items, nextCursor }`。

### 5.2 清单

**项目 `yuri.projects`**

| 方法 | 说明 | 远程 | 现有入口 → 实现 |
|---|---|---|---|
| `list({ target?, query? })` | 已注册项目 | ✓ | A `list_projects`、S `list` / `remote-projects` → `contact-runner.ts` `listProjects` 端口、`projects.ts:329` |
| `add({ path \| paths, primaryPath?, label?, target? })` | 注册已有目录；带 `target` 时注册远程项目 | ✓ | A `register_project` / `register_remote_project`、S `add` / `add-remote` → `server.ts:2259`、`remoteHostGateway.registerProject` |
| `update(projectId, { label?, paths?, addPath?, removePath?, primaryPath? })` | 修改项目 | — | S `update` → `projects.ts:342` |
| `remove(projectId)` | 取消注册（不删文件和会话） | — | S `remove` → `projects.ts:350` |

**会话 `yuri.sessions`**

| 方法 | 说明 | 远程 | 现有入口 → 实现 |
|---|---|---|---|
| `list({ project?, directory?, query?, status?, settled?, limit?, cursor?, target? })` | 会话列表；`status`: `running` / `idle` / `failed` | ✓ | A `list_sessions`、S `task-sessions` / `task-view` → session index / `api.session.list` |
| `active({ directory?, target? })` | 正在运行的会话 | ✓ | A `list_active_sessions` → `api.session.active` |
| `read(sessionID, { limit?, before?, target? })` | 读取消息（有界） | ✓ | A `read_session`、S `read-session` → `listSessionMessages` |
| `changes(sessionID, { target? })` | 会话改动的文件摘要 | ✓ | 新开放 → `sessions/turn-pages-and-cache.ts:1133` |
| `create({ project \| directory, prompt?, title?, model?, agent?, variant?, branch?, reuse?, reportTo?, wait?, visible?, target? })` | 新建会话并发送提示词。`reuse: sessionID` 续写已有会话；`reportTo: 助手` 时会话结束后结果交给该助手；`wait: true` 时等会话结束再返回；所有脚本新建会话默认隐藏，传 `visible: true` 后在外层会话列表与任务视图可见 | ✓ | A `assign_session`、S `create-session` → `assign.ts` `assignSession`；`reportTo` 复用 `upsertContactWatch` |
| `prompt(sessionID, text, { wait?, target? })` | 向已有会话追加消息 | ✓ | A `steer_session`、S `prompt-session` |
| `wait(sessionID, { target? })` | 等会话结束，返回 `{ status, error? }` | ✓ | 复用定时任务的结算判断（`checkSessionState` / `probeUpstreamSessionState`） |
| `stop(sessionID, { target? })` | 中止运行 | ✓ | A `stop_session` |
| `fork(sessionID, { messageID?, target? })` | 分叉会话 | ✓ | 新开放 → `/api/session/:id/fork` |
| `update(sessionID, { title?, pinned? })` | 改标题、置顶 | — | 新开放 → `sessions/metadata-and-folders.ts:770` |
| `archive(sessionID, { target? })` / `unarchive` | 会话归档 | ✓ | A `archive_session`、S `archive-session` / `archive-remote-session` |
| `settle(sessionID)` / `unsettle` | 任务视图中的「已处理」 | — | S `settle-session` / `unsettle-session` → `sessionIndexService.setSettled` |
| `remove(sessionID, { target? })` | 永久删除 | ✓ | A `delete_session` |
| `import({ directory, messages \| events, title?, source?, sourceId?, registerProject? })` | 导入历史对话 | — | S `import-session` → `projects-import.ts` `runImportSession` |
| `watch(sessionID, assistant, { target? })` | 让助手跟进一个已有会话的结果 | ✓ | A `watch_session` → `upsertContactWatch` |
| `watchProject(projectId, assistant, { enabled, instructions?, qaModel?, fixerModel? })` | 让助手跟进项目内所有会话 | — | A `configure_project_session_watch` → `projectWatches.configure` |

**助手 `yuri.assistants`**

| 方法 | 说明 | 现有入口 → 实现 |
|---|---|---|
| `list()` / `get(assistant)` | 助手列表、设置 | A `get_assistant_settings` → `service.ts` `getAssistantSnapshot` |
| `create({ name, model?, defaultPrompt? })` | 新建助手 | A `create_assistant` → `service.ts:373` |
| `update(assistant, { name?, defaultPrompt?, model?, agent?, variant?, mode?, workspacePath?, pinned? })` | 修改设置 | A `update_assistant_settings` → `service.ts:419` |
| `remove(assistant)` | 删除助手 | A `delete_assistant` → `service.ts:503` |
| `send(assistant, message, { wait? })` | 发一条可执行的消息；默认等这一回合结束，返回 `{ replied, text? }` | A `message_assistant` → `service.ts:1362` + `whenSettled` |
| `resetMemory(assistant)` / `clearHistory(assistant)` | 清空记忆 / 清空聊天记录 | A `new_conversation` / `clear_chat_history` → `service.ts:664` / `678` |
| `searchMemory(assistant, { query?, from?, to?, limit?, cursor? })` / `readMemory(assistant, messageID)` | 检索助手记忆 | A `search_memory` / `read_memory` → `memory.ts` |

`assistant` 参数接受助手 ID 或准确的显示名，同名时报错要求用 ID。

**定时任务 `yuri.tasks`**

| 方法 | 说明 | 现有入口 → 实现 |
|---|---|---|
| `list({ project?, query? })` / `get(taskId)` | 任务列表与详情 | A `list_scheduled_tasks`、S `list` / `get`、M `list` → `scheduled-tasks.ts` `list` / `get` |
| `create({ name, schedule, script \| execution, project?, enabled? })` | 新建任务 | A `schedule_task`、S `create`、M `create` → `upsert` |
| `update(taskId, patch)` / `pause` / `resume` / `remove` | 修改、暂停、恢复、删除 | A `update_scheduled_task`、S `update` / `pause` / `resume` / `delete`、M `update` / `delete` |
| `runNow(taskId)` | 立即运行 | S `run-now`、M `run` → `runNow` |
| `runs({ taskId?, limit?, cursor? })` | 运行记录 | S `list-runs` → `listRuns` |

**模型 `yuri.models`**

| 方法 | 说明 | 现有入口 → 实现 |
|---|---|---|
| `list({ target?, directory? })` | 已连接模型及偏好（默认模型、收藏、最近使用） | A `list_models` → `loadModels`、`readModelPreferences` |
| `match(query, { target? })` | 按关键词模糊匹配最贴合的可用模型（同时兼容 `providerID/modelID`、`modelID`、`name` 与 provider 名，支持单字符串或兜底数组），返回 `{ providerID, modelID, variant? }`；全部未命中抛 `model_unavailable` | 新增工具函数，基于 `list` |
| `pick(candidates, { target? })` | （兼容保留）从精确候选列表里返回第一个当前可用的 `{ providerID, modelID, variant? }`；全部不可用时抛 `model_unavailable` | 新增工具函数，基于 `list` |

**其他**

| 方法 | 说明 | 远程 | 现有入口 → 实现 |
|---|---|---|---|
| `yuri.hosts.list()` | 已授权的远程机器及其 `target` | — | A `list_remote_hosts`、S `remote-hosts` |
| `yuri.git.status({ project \| directory, target? })` / `diff(...)` / `diffSummary(...)` | Git 状态与差异 | ✓ | 新开放 → `workspace/git-service.ts:504` / `529` / `533` |
| `yuri.web.search(query, { providerID?, limit? })` / `providers()` | 网页搜索 | ✓ | A `websearch` / `list_websearch_providers` |
| `yuri.opencode.list(resource, { query? })` / `readSkill(id)` | OpenCode 的 skill / agent / command / MCP 目录 | ✓ | A `list_opencode_capabilities` / `read_opencode_skill` |
| `yuri.links.session(sessionID, { directory? })` 等 | 生成 `yuri://` 深链字符串 | — | 纯函数，在 guest 内实现（`skill/references/deep-links.md`） |
| `yuri.github.issues.list({ project \| directory, page?, target? })` / `issues.get(...)` / `issues.comments(...)` / `pulls.list(...)` | 读取项目仓库的 GitHub issue / PR，使用 Yuri 中连接的 GitHub 账号，token 不进入脚本、结果、日志或运行记录 | ✓ | 新开放 → `workspace/projects-preview-terminal.ts` `/api/github/*` 的同一实现；带 `target` 时经执行租约调用对方机器的 `/api/github/*`，使用对方机器连接的账号 |
| `yuri.plugins.<pluginId>.<tool>(input)` | 插件提供的能力（§9.1） | — | `YuriPlugin.tools` |
| `yuri.mcp.list(...)` / `yuri.mcp.call(server, tool, args, ...)` | 调用 OpenCode 中已配置的 MCP server（§9.2） | 视 §9.2 | OpenCode MCP |
| `yuri.api.describe(prefix?)` | 当前可用的全部方法及签名、说明、参数 schema（§9.3） | — | handler 元数据注册表 |

### 5.3 不纳入的操作

| 操作 | 原因 |
|---|---|
| `notify_user`、`stay_silent`、`reference_resource`、`load_tools`、`skill` | 只在助手回合里有意义。需要通知用户时用 `yuri.assistants.send` 交给助手，由助手决定是否通知、怎么通知；资源引用用 `yuri.links` |
| 助手的 `read` / `write` / `edit` / `bash` | 脚本不直接访问文件和进程；需要改代码时用 `yuri.sessions.create` 交给会话 |
| SSH 配置（`setup`）、Relay 配对（`pair`）、配置同步 | 会生成凭据或修改本机 SSH 配置，凭据不得进入脚本结果、日志或运行记录 |

### 5.4 合并时的取舍

现有几处实现之间有差异，统一后按下面处理，handler 只保留一份实现：

| 能力 | 取舍 |
|---|---|
| 注册本地项目 | 以 S `add` 为准（支持多路径、`primaryPath`），并保留 A 侧的 realpath 与「拒绝助手工作区目录」校验 |
| 注册远程项目 | 统一 `label ≤ 80` 校验（S 现有规则） |
| 会话列表 | 返回字段取并集：`sessionID, title, directory, updatedAt, status, settled, pinned, archivedAt` |
| 归档 vs 已处理 | 保持两种不同状态：`archive` 是会话归档，`settle` 是任务视图的「已处理」（见 `skill/references/projects.md`） |
| 创建定时任务 | 不写 `enabled` 时默认启用；模型缺省规则同 §5.1 |
| 删除助手 | 现有工具描述称会删除该助手的定时任务，实际只删除关联记录。`yuri.assistants.remove` 以实际行为为准，并同步修正工具描述 |

### 5.5 运行上下文与来源标记

`yuri.*` handler 从 `ctx`（§3.2）取运行身份，自动写入来源标记；脚本参数不能指定或覆盖这些字段。

**`sessions.create` 新建的会话**

| 运行类型 | 写入 `metadata.yuri` | 默认标题 | 可见性 |
|---|---|---|---|
| 任务运行（`scheduled` / `manual`） | `scheduledTask: { taskID, projectId, runId, visible?: true }` | 默认 `formatScheduledSessionTitle(任务名)`；`visible: true` 时不带 `[Scheduled]` 前缀，保留显式 `title` 或任务名 | 默认不进侧边栏与任务视图、算作系统会话；传 `visible: true` 时在外层会话列表与任务视图可见，且自动智能标题不覆盖脚本标题，仍不触发项目 review |
| `adhoc`，调用方为助手 | 默认 `assistant: { assistantID }`；`visible: true` 时附带 `assigned: { from: 'contact', assistantID }` | 脚本传入的 `title` 或首条提示词 | 默认隐藏；传 `visible: true` 时与助手 `assign_session` 一致，可见 |
| `adhoc`，调用方为用户或会话 | 默认 `script: { runId, visible: false }`；`visible: true` 时不写隐藏标记 | 同上 | 默认隐藏；传 `visible: true` 时作为普通会话可见 |

- 现有读取方（`sessions/session-index.ts` `isVisibleSession`、`sessions/metadata-and-folders.ts` `isSystemOwnedSession`、`packages/ui/src/lib/session-retention-policy.ts`、`packages/nsh/projects-remote-catalog.ts`、`assistants/contact-runner.ts` 项目 review 跳过逻辑）无需修改。
- `reuse` 续写已有会话时不改写其 metadata。
- 运行记录的调用记录保存新建会话的 ID，会话 metadata 保存 `runId`，双向可查。

**`assistants.send` 发出的消息**

- 任务运行：回合 ID 使用 `scheduled_<assistantID>_<runId>` 前缀，消息注明来自哪个定时任务，助手据此区分「定时任务触发」与「用户本人发言」（沿用 `contact-store.ts` 对 `scheduled_` 前缀的来源标注）。
- `adhoc`：按调用方标注来源（用户 / 会话 / 另一个助手），与 `message_assistant` 的发送者署名一致。

本规格只新增 `yuri.*` 这一处暴露面。助手工具和 Skill helper 改为复用这些 handler 属于后续收口工作，不在本次范围内，期间两者行为保持不变。

---

## 6. 持久化

沿用 `scheduled-tasks.sqlite`。

- `scheduled_task.execution`：统一为脚本形态 `{ kind: 'script', source: string }`，只保留一条执行路径。
  - 启动时把现有会话形态任务（`prompt` / `providerID` / `modelID` / `agent` / `variant` / `goalEnabled` / `reuseSession`）自动迁移为等价脚本：复用会话、`/命令` 与 goal、模型与 variant、会话标题与隐藏标记、运行记录关联的会话、`last_session_id` 与助手结果回传全部保持原语义。迁移幂等，单个任务迁移失败不影响其他任务，并保留原数据可重试。
  - 写入时仍接受会话形态输入（旧客户端、助手工具、Skill helper），服务端按同一规则生成脚本后保存。
  - 迁移完成后移除会话形态的专用执行路径。
- 脚本任务不强制绑定项目：`project_id` 为空字符串表示全局任务。`requireProject` 只对会话形态生效。
- `scheduled_task` 新增列 `script_state TEXT`（`run.state` 的 JSON）。
- `scheduled_task_run` 新增列：`trigger` 增加 `adhoc`；`status` 增加 `skipped`、`cancelled`；新增 `caller`、`source_snapshot`、`trace`（JSON 数组）、`logs`、`result`、`skip_reason`。`adhoc` 运行的 `task_id` 为空字符串，`task_name` 取提交时的 `name`。
- 运行记录保留策略沿用现有表；`trace` / `logs` / `result` 受 §3.4 上限约束。

### 调用记录条目

```ts
{ seq: number; line: number; name: string; args: string; ok: boolean;
  result?: string; error?: { code: string; message: string };
  startedAt: number; durationMs: number }
```

---

## 7. 打包

- 两个依赖同时加入 `packages/gateway/package.json` 与 `packages/web/package.json`（`dist-gateway` 以 `packages: 'external'` 构建，依赖由 `@yuriai/web` 安装）。
- `@jitl/quickjs-wasmfile-release-sync` 通过自身包内相对路径加载 `.wasm`。需验证：`build:gateway` 产物在 Bun 与 Node ≥ 22.13 下均能加载；NSH Desktop 打包后的 `node_modules` 包含 `.wasm` 文件。

---

## 8. 实施顺序与验证

1. `domains/scripts/`：引擎封装、宿主桥、全局对象、限制、取消；Vitest 覆盖行号、JSON 往返、抛错、CPU/内存/调用次数上限、取消、`run.state` 写回规则。
2. §5 API 的 handler，逐个绑定现有 domain service；每个 handler 有成功、失败与远程目标（如适用）用例。
3. 定时任务接入：脚本形态任务的调度、`skipped` / `overlap`、运行记录新列；现有会话形态任务的测试全部保持通过。
4. 入口：HTTP、助手 `run_script`、Skill helper `run-script` 与 `yuri` Skill 参考文档。
5. 打包验证（§7）。
6. NSH 界面（列表、详情、单次运行、编辑器）。
7. `yuri.github.*`（§5.2）与 `script-workflows.md`「轮询外部变化」写法。
8. handler 元数据注册表与 `yuri.api.describe`、`GET /api/yuri/scripts/api`（§9.3）；插件 `tools` 进入脚本（§9.1）。
9. MCP：在 §9.2 调研结论的范围内实现 `yuri.mcp.*`；不支持的部分按 §9.2 报错并记录，不做替代方案。
10. NSH 界面：缺失依赖提示、编辑器补全。

每步完成后运行 `bun run --cwd packages/gateway type-check` 与相关 Vitest 文件。

---

## 9. 扩展

外部能力从三处进入脚本，凭据始终留在提供方，不进入脚本、结果、日志与运行记录：

| 来源 | 适合 | 凭据所在 | 脚本写法 |
|---|---|---|---|
| 内置 | Yuri 已有的集成（如 GitHub） | Yuri 宿主 | `yuri.github.*` |
| Yuri 插件 | 企业内部系统等 | 插件 | `yuri.plugins.<id>.*` |
| MCP | OpenCode 中已配置的 MCP server | OpenCode | `yuri.mcp.*` |

### 9.1 插件

- 复用现有 `YuriPlugin.tools`（`plugins/plugin-host.ts`），不新增第二套能力声明：同一份定义同时提供给助手与脚本，脚本中为 `yuri.plugins.<pluginId>.<toolName>(input)`（`pluginId` 不是合法标识符时用方括号访问）。
- `YuriAssistantTool.execute` 增加可选第二参数 `ctx: { signal, caller, runId?, task?, surface: 'assistant' | 'script' }`；只接受一个参数的现有插件不受影响。宿主不给插件调用设固定超时，以 `signal` 取消。
- `YuriAssistantTool` 增加可选 `sensitive: true`：调用记录中不保存其返回内容（记为 `[redacted]`）。
- 插件只能使用 `yuri.plugins.<pluginId>` 命名空间，不能覆盖内置方法；同一插件内工具重名时注册失败。
- 插件调用第一版只在本机执行；带 `target` 时报 `remote_unsupported`，不回落本机。
- 插件停用或卸载后调用报 `plugin_unavailable`。保存任务时静态扫描源码中的 `yuri.plugins.<id>.<tool>` 与 `yuri.mcp.call('<server>', '<tool>'` 计算依赖；任务的读接口返回 `missingDependencies`，界面提前提示。

### 9.2 MCP

- `yuri.mcp.list({ project | directory })` → `{ servers: [{ name, status, tools: [{ name, description, inputSchema }] }] }`。
- `yuri.mcp.call(server, tool, args, { project | directory })` 调用 MCP 工具，返回其 JSON 结果；全局任务必须写 `directory`。
- 调用经 OpenCode 执行，凭据不离开 OpenCode：优先使用 `@opencode/client` 的官方接口；没有官方接口时扩展 Yuri 已有的 OpenCode 桥接插件 RPC（`llm/bridge-contract.ts` 同一机制），不自造 HTTP 协议。
- **调研门槛**：实现前确认目标 OpenCode 版本（当前锁定的 `@opencode/core` / `@opencode/client` 版本）是否提供 MCP 工具调用，结论写入本节。不支持的部分对应方法报 `unsupported`；升级 OpenCode 依赖需另行确认，不在实现中自行升级。
- 第一版只在本机执行；带 `target` 时报 `remote_unsupported`。

Gateway 的 `bun.lock` 与包内安装目录均锁定 `@opencode/core`、`@opencode/client` 2.2.1。按该版本的发布包核对：

| 能力 | 2.2.1 的接口与范围 |
|---|---|
| 服务状态 | 官方客户端 `mcp.list({ location: { directory } })` 返回该 Location 的 server 名和状态。`mcp.resource.catalog` 只返回资源目录。 |
| 工具目录与调用 | 官方客户端没有工具目录或直接调用接口。OpenCode 的 Location 内部服务 `@opencode/core/mcp/index` 提供 `tools()` 和 `callTool({ server, name, args, sessionID? })`。现有 Yuri Bridge 的 RPC 在目标 Location 的 Effect 上下文内执行，可以按同一机制扩展，凭据由 OpenCode 保管。Location 必须来自请求目录，桥不可用时应返回明确错误。 |
| MCP 业务事件 | 已发布客户端、核心服务和插件上下文均未开放通用 MCP 业务事件订阅。`mcp.status.changed` 与 `mcp.resources.changed` 是状态和资源目录失效通知。它们通过 OpenCode 的实时事件流投递，带 Location，只覆盖连接期间的通知。客户端断线后需重新订阅，缺口期间的通知无法重放。（事件触发不在本规格内，此行仅记录调研结论。） |

版本依据为安装包的 `client/dist/promise/generated/{client,types}.d.ts`、`core/dist/types/mcp/index.d.ts` 与 `plugin/dist/{effect,promise}/mcp.d.ts`。相邻 OpenCode 源码中的新事件实现不代表 2.2.1 的发布能力。以上为接口核对，Bridge 工具调用仍需在目标 Location 实跑验证。

### 9.3 API 描述

- handler 注册表为每个方法保存元数据 `{ name, signature, description, inputSchema?, remote: boolean, source: 'builtin' | 'plugin' | 'mcp' }`。内置 handler 在工厂旁声明元数据，插件取自 `tools`，MCP 取自 `mcp.list`。
- `yuri.api.describe(prefix?)` 返回元数据；`GET /api/yuri/scripts/api` 提供同一份数据给 NSH 编辑器补全。
- 渐进披露：`run_script` 工具说明与 `yuri` Skill 只列出命名空间与一句话说明（内置方法仍以 `scripts.md` 为准），插件与 MCP 的细节由 `yuri.api.describe` 按需获取。
