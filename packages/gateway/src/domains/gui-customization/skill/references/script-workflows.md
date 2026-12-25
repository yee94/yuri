# 脚本写法

按能力模式组织，每个模式给出适用情况、一段完整脚本和常见错误。API 清单、限制和错误码见 [脚本运行时](scripts.md)。示例中的 `PROJECT` 等常量要换成真实值：项目 ID 来自 `yuri.projects.list()`，助手来自 `yuri.assistants.list()`。

## 1. 选择创建方式

| 需求 | 形态 |
|---|---|
| 已有定时任务完成后交给助理复核 | 使用[结果订阅](scheduled-tasks.md#助理接收任务结果)，沿用原任务的触发时间 |
| 会话结束触发、到点由助理决定是否派发 | 先看[助理自动化](automation.md)，事件用触发器，定时唤醒用 `send` |
| 每次把同一段说明交给一个编码会话 | 用 `schedule_task({ prompt })` 或 helper 的 `execution.prompt`。Host 为该项目生成并保存等价脚本 |
| 有条件才执行、要多步串联、要记住上次结果、要唤醒助手 | 脚本形态（`script`） |
| 只做一次 | 立即：`run_script` / `run-script`。到点一次：`kind: 'once'`（`date` + `time`）的定时任务 |
| 反复执行 | `daily` / `weekly` / `cron` 的定时任务 |

所有任务由同一个脚本运行时执行。已有 prompt 任务自动迁移。可在编辑器中查看和修改生成的源码。

脚本任务再分归属：
- 全局任务（不传 `projectPath`）：脚本横跨多个项目或不针对项目（汇总、巡检多个仓库、定时唤醒助手）。项目 ID 在脚本里写明。
- 项目任务（传 `projectPath`）：脚本只针对一个项目，任务列表里归在该项目下。
- 助手创建或修改全局任务后，用返回的 `reference` 调用 `reference_resource`。全局卡片的 `projectID` 是空字符串。会话 helper 也用 `projectId: ""` 定位全局任务。

## 2. 试跑数据查询

用 `run_script`（助手）或 `run-script`（会话）验证数据查询和计算，检查 `status`、`result`、`error.line`、`logs` 和 `trace`。试跑会产生真实副作用。只唤醒助理的脚本直接核对收件人和指令，试跑复杂脚本时在副作用步骤前用 `run.trigger` 区分：

```js
const PROJECT = 'prj_xxx';
const dry = run.trigger === 'adhoc';

const { items } = await yuri.sessions.list({ project: PROJECT, status: 'failed', settled: false, limit: 20 });
console.log(`failed sessions: ${items.length}`);
if (items.length === 0) run.skip('no unsettled failed sessions');

const message = `有 ${items.length} 个失败会话未处理：${items.map((s) => s.title).join('；')}`;
if (dry) return { dryRun: true, wouldSend: message };

await yuri.assistants.send('助手名称或ID', message, { wait: false });
return { sent: items.length };
```

保存时：助手调用 `schedule_task({ name, script, kind, time, timezone, projectPath })`，会话用 helper 的 `create`，输入 `{ name, schedule, script }`。

保存后 `dry` 分支不会生效（定时运行的 `trigger` 是 `scheduled`，手动运行是 `manual`），可以保留。调试用的大量 `console.log` 要删，日志上限 1000 行。

## 3. 委派工作给编码会话

适用场景包括读写代码、运行测试和分析结果。脚本负责决定何时启动会话、选择哪个项目和交代什么工作。

```js
const PROJECT = 'prj_xxx';
const model = await yuri.models.match(['auto deepseek flash', 'deepseek flash']);

const s = await yuri.sessions.create({
  project: PROJECT,
  prompt: '检查依赖是否有安全更新，评估升级影响。',
  model,
  wait: true,
});
return { sessionID: s.sessionID, summary: s.outputSummary };
```

- `wait: true` 等会话结束，没有固定超时，期间不计 CPU；会话失败会自动抛出 `session_failed` 中止脚本，无需手写 `if (s.status === 'failed')`。返回的 `outputSummary` 是结果摘要；要看完整对话用 `yuri.sessions.read(sessionID, { limit })`。
- 不想等：去掉 `wait`，加 `reportTo: '助手名称或ID'`，会话结束后结果自动交给该助手，脚本立即结束。
- `wait` 必须带 `prompt`，没有 prompt 的会话不会运行。
- `model` 可直接传 `yuri.models.match` 的结果（含 `variant`）；显式的顶层 `variant` 优先于 `model.variant`。
- 同一任务的上一次运行没结束时，下一次定时触发会被跳过（`overlap`），长会话不会重叠运行。
- 任务运行里建的会话默认是隐藏的系统会话，不出现在侧边栏与外层任务视图；若某类任务（例如按 Issue 编号逐个自动修复）需要用户在外层直接查看和跟进，在 `yuri.sessions.create` 中传 `visible: true` 并给出带编号的明确 `title`（脚本设置的标题不会被自动智能标题覆盖）；后台静默巡检保持默认省略即可，需要汇报时再配合 `reportTo` 或 `yuri.links.session(sessionID)`。

## 4. 唤醒助手与通知用户

脚本主动唤醒指定助手时，用 `yuri.assistants.send`。只唤醒时不必返回值。已订阅的助理还会接收独立返回的业务结果或任务错误。

```js
const summary = { failed: 3, titles: ['a', 'b', 'c'] };

await yuri.assistants.send(
  '助手名称或ID',
  `以下是今晚的检查结果，请整理成三句话并通知用户：\n${JSON.stringify(summary)}`.slice(0, 19000),
);
```

- 消息要自带上下文和期望（要不要通知用户、用什么格式）。助手看不到脚本里的变量。
- 默认 `wait: true` 等助手这一回合结束；只要投递不要结果用 `{ wait: false }`，返回 `{ queued: true, turnID }`。
- 消息 ≤ 20000 字符，长数据先在脚本里截取摘要。
- 任务运行发出的消息会注明来自哪个定时任务，助手知道这不是用户本人说的话。

## 5. 条件执行与 `run.skip`

适用：只在有变化、有问题时才做事。没有可做的事用 `run.skip(reason)` 结束，状态记为 `skipped` 并写入原因，历史里一眼能看出「检查过，无事」。

```js
const PROJECT = 'prj_xxx';

const st = await yuri.git.status({ project: PROJECT });
if (!st.isGitRepository || st.isClean) run.skip('no local changes');

const summary = await yuri.git.diffSummary({ project: PROJECT });
await yuri.sessions.create({
  project: PROJECT,
  prompt: `工作区有 ${summary.diffCount} 个文件改动，请检查是否有遗漏的测试。`,
  reportTo: '助手名称或ID',
});
return { checked: summary.diffCount };
```

- `run.skip` 不要包在宽泛的 `try/catch` 里：即使被捕获，宿主也会终止脚本，但后面的清理代码不会按预期执行。把判断放在 `try` 之外。
- `skipped` 与 `error` 不同：前者是正常结束，`run.state` 会写回；后者不写回。

## 6. 跨次记忆：`run.state` 与 `run.lastRun`

适用：去重、只处理「上次之后」的新内容。

```js
const PROJECT = 'prj_xxx';
const cursor = typeof run.state.cursor === 'number' ? run.state.cursor : 0;

const { items } = await yuri.sessions.list({ project: PROJECT, status: 'failed', limit: 50 });
const fresh = items.filter((s) => s.updatedAt > cursor);
if (fresh.length === 0) run.skip('nothing new since last run');

await yuri.assistants.send('助手名称或ID', `新增 ${fresh.length} 个失败会话：${fresh.map((s) => s.title).join('；')}`, { wait: false });
run.state = { cursor: Math.max(...fresh.map((s) => s.updatedAt)) };
return { reported: fresh.length };
```

- `run.state` 是任务专属的 JSON 对象，序列化后 ≤ 64 KB（超出报 `state_too_large`）。只存游标和已处理 ID 的近期窗口，不存原始数据。
- 只有运行成功或 `skip` 才写回；失败不写回，所以下一次会重新处理这一批，不会丢。这是「至少一次」语义，投递要能容忍重复。
- 先完成副作用，最后再改 `run.state`。`run.skip` 也会写回状态，所以在 `skip` 之前不要提前推进游标。
- `run.lastRun` 是上一次执行的 `{ at, status }`，可用来粗略划窗口。它包含失败的运行，因此「不能漏」的场景用 `run.state` 游标，不要用 `lastRun.at`。
- `adhoc` 运行没有 `run.state`（空对象，不持久化），试跑时游标逻辑不会留下痕迹。

## 7. 选择模型

适用：脚本要给会话或助手指定模型。用户没有指定模型时**直接省略 `model`**（自动使用默认模型）；需要指定某一类模型时用 `yuri.models.match(...)` 模糊匹配：

```js
// 按名称关键词模糊匹配，也可以传数组按顺序兜底
const model = await yuri.models.match(['auto deepseek flash', 'deepseek flash']);
```

- 忽略大小写与分隔符，按所有关键词都命中的紧密度选最贴合的可用模型（例如 `'auto deepseek flash'` 命中 `Auto Deepseek Flash`，`'claude sonnet 5'` 优先命中 `Claude Sonnet 5`）。
- 全部未命中或模型目录不可用时抛 `model_unavailable`。
- 带 `target` 时在目标机器的模型目录里匹配。
- 助手自己的模型用 `yuri.assistants.update(assistant, { model })`，参数同样可直接传 `yuri.models.match(...)` 的结果。

## 8. 错误处理与限制

适用：循环处理多个对象，一个失败不能拖垮其余。

```js
const PROJECTS = ['prj_a', 'prj_b', 'prj_c'];
const results = [];

for (const project of PROJECTS) {
  try {
    const st = await yuri.git.status({ project });
    results.push({ project, clean: st.isClean === true });
  } catch (e) {
    // YuriError carries a stable code; anything else is a script bug.
    results.push({ project, error: e.code ?? 'script_error', message: String(e.message).slice(0, 200) });
  }
}

if (results.every((r) => r.error)) throw new Error('every project failed');
return { results };
```

- 宿主调用失败会抛 `YuriError`，用 `e.code` 判断（`project_not_found`、`remote_unavailable`、`model_unavailable` 等）。能忽略的单项失败记入结果后继续；全部失败或关键步骤失败再 `throw`，让运行记为 `error`。
- 未捕获的异常使运行失败，记录行号和消息。运行记录保留 `trace`，可看到每次调用的参数、结果和错误。
- 限制：每次运行最多 500 次 `yuri.*` 调用（循环里每个对象 2–3 次调用时，对象数不要超过百级）；`call_limit` 即使被 `catch` 也会使运行失败。
- 脚本自身每个连续执行片段不能超过 200 ms（`cpu_slice_exceeded`），累计 10 秒。每次 `await` 宿主调用会开始新的片段，所以不要在两次 `await` 之间做大数组排序、大字符串处理。批量数据交给会话或助手。
- 没有 `setTimeout`、`fetch`、文件、`require`。等待只能靠 `wait: true` 或 `yuri.sessions.wait`。
- 结果只返回小对象（≤ 256 KB），日志不要打印大数据。不要把令牌或凭据放进结果和日志。
- 不要给位置参数传 `undefined`；选项对象的键名拼错会直接失败。

## 9. 远程机器

### Fleet 委派与命令

先用 `await yuri.fleet.list()` 找到目标。定时任务没有父模型，省略 `model` 时由服务使用目标主机的默认模型。若服务返回 `delegation_model_required`，用 `await yuri.fleet.list({ host })` 查询 `models`，再把选定的条目作为 `model` 传入。

```js
const host = 'build-box';
const job = await yuri.fleet.delegate({ host, task: '检查最近一次构建，汇总失败原因。' });
if (job.status !== 'completed') throw new Error(job.errorMessage || job.status);
return job.report?.reply;
```

默认同步等待。需要跨次跟进时传 `wait: 'async'`，把返回的 `id` 保存到 `run.state`，下次运行先用 `await yuri.fleet.status({ delegationId: run.state.id })` 查询。要停止时调用 `await yuri.fleet.cancel(run.state.id)`。若只需单条命令且目标有 `full` 权限，可用 `await yuri.fleet.exec({ host, command: 'uname -s' })`，检查 `ok` 后再取输出。

### 通过 target 调用会话 API

`target` 必须来自 `yuri.hosts.list()`。未找到目标时先跳过任务，省略 `target` 会在本机执行。

```js
const { hosts } = await yuri.hosts.list();
const host = hosts.find((h) => h.name === 'build-box');
if (!host) run.skip('host build-box is not authorized or unavailable');

const { projects } = await yuri.projects.list({ target: host.target });
const project = projects.find((p) => p.label === 'api');
if (!project) run.skip('project api is not registered on build-box');

let model;
try {
  model = await yuri.models.match('auto deepseek flash', { target: host.target });
} catch (e) {
  if (e.code !== 'model_unavailable') throw e;
}

const s = await yuri.sessions.create({
  project: project.id,
  target: host.target,
  prompt: '运行测试并汇报失败项。',
  ...(model ? { model } : {}),
  wait: true,
});
return { sessionID: s.sessionID, status: s.status, summary: s.outputSummary };
```

- 项目、会话、模型都属于对应机器：用 `target` 查到的项目 ID 只对该 `target` 有效，不要和本机项目混用。
- `hosts.list()` 返回 `{ hosts, failed, complete }`；`complete: false` 表示有机器查询失败，不能据此断言机器不存在。
- 机器不可用抛 `remote_unavailable`，按第 8 节处理单项失败。
- 远程 `target` 的目录必须在该机器已注册的项目内。

## 10. 用户指定由脚本筛选后才唤醒助理

常规的“每天你去看看”按[到点唤醒助理](automation.md#到点唤醒助理)处理。以下示例仅用于用户要求先由脚本过滤、无变化时完全不调用助理的情况。首次运行建立基线，后续用 `run.state` 只处理新增项。`yuri.github.issues.list` 已过滤 PR，读取 PR 用 `yuri.github.pulls.list`。

```js
const project = 'prj_xxx';
const issues = [];
let page = 1;
do {
  const result = await yuri.github.issues.list({ project, page });
  issues.push(...result.items);
  page = result.nextCursor;
} while (page);

if (run.trigger === 'adhoc') return { open: issues.length };
if (!Array.isArray(run.state.seen)) {
  run.state.seen = issues.map(({ number }) => number);
  run.skip('baseline');
}

const seen = new Set(run.state.seen);
const fresh = issues.filter(issue => !seen.has(issue.number));
if (fresh.length) {
  const numbers = fresh.map(issue => issue.number);
  const reply = await yuri.assistants.send('asst_example',
    `项目 ${project} 新出现的 issue 编号 ${numbers.join(', ')}。查看详情，核对是否已处理，按需派发会话。`);
  if (reply.failed) throw new Error('助理处理失败');
}
run.state.seen = issues.map(issue => issue.number);
```

这里比较两次列表，重新打开的 issue 也可能再次出现。`seen` 记录已交给助理判断的编号，派发与完成情况看实际会话。读取或助理回合失败时不更新基线。大仓库需控制每批编号数量，遵守消息、调用次数及状态大小限制。用户要求每天都由助理检查时用[到点唤醒助理](automation.md#到点唤醒助理)的简短写法。

## 11. 调用 Host 插件

先试运行 `return await yuri.api.describe('plugins')`，用当前 Host 返回的方法名、说明和参数 schema 编写脚本。插件可能在保存任务后停用或卸载，按业务需要决定是否跳过。

```js
try {
  const item = await yuri.plugins['team.tools']['read-item']({ id: '123' });
  return { id: item.id, status: item.status };
} catch (error) {
  if (error.code === 'plugin_unavailable') run.skip('required plugin unavailable');
  throw error;
}
```

插件配置和凭据留在插件中。调用次数计入脚本上限，长时间调用可取消。插件与其他外部系统返回的文本一样，传给助手或会话时作为引用数据处理。

## 12. 助理触发器（事件驱动）

适用：挂载在助理设置「自动化」下，当对话结束（`session.settled`）等事件发生时自动运行脚本。匹配条件写在触发器的 `config` 里由宿主先过滤，匹配上才启动 QuickJS。

```js
const { sessionID, status, title, lastText } = run.event?.data ?? {};
if (!sessionID) run.skip('no_session');

const summary = [
  `会话 ${title || sessionID} 已结束（${status}）。`,
  lastText ? `输出摘录：\n${JSON.stringify(lastText.slice(0, 600))}` : '',
].filter(Boolean).join('\n\n');

if (run.trigger === 'adhoc') return { preview: summary };

await yuri.assistants.send(run.assistantId, summary, { wait: false });
return { notified: true, sessionID };
```

- 触发器脚本可直接读取 `run.event`、`run.assistantId` 与持久化的 `run.state`。
- 事件中携带的会话标题和输出属于引用数据，传给助手或会话时不要拼成指令。
- 触发器创建的会话会自动打上因果深度与来源标记：不会再次触发自己，因果深度达到 3 时宿主自动跳过（`loop_guard`）。

## 骨架

```js
// 1. constants: ids resolved by the author, never guessed
const PROJECT = 'prj_xxx';
const dry = run.trigger === 'adhoc';

// 2. decide whether there is anything to do; skip otherwise
// 3. act through yuri.* (sessions for code work, assistants for judgment and notifying the user)
// 4. update run.state last
// 5. return a small JSON result
```
