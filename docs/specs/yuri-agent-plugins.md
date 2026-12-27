# Yuri 插件跨 Agent 接入可行性方案

本文保留设计时的架构、问题和验收目标。实施后的行为以 [Gateway 使用与验收说明](../../packages/gateway/AGENT-PLUGINS.md) 和 [SDK 契约](../../packages/gateway/AGENT-PLUGIN-SDK.md) 为准。

## 一、结论

1. 在执行项目的 Yuri Host 上扩展现有 `YuriPluginHost`。插件只安装到 Yuri，按租户和项目授权。一个插件可以同时贡献 Skill、Method、Tool、Hook、指令片段和已有 GUI。
2. 所有终端共用 Yuri 能观察和控制的流程。进入第三方 Agent 内部后，以实际协商到的扩展点为准。模型能调用 Yuri 工具、Yuri 能阻止该工具运行、Yuri 能阻止第三方自带 Shell，是三项独立能力。
3. 保留原 OpenCode 共享服务、模型选择、角色和用户已经安装的插件。共享服务只走原生路径和 Yuri 外围能力。需要修改运行时内部行为时，使用通过隔离测试的私有执行环境。禁止往共享服务注册全局插件，即使插件承诺按会话过滤。
4. 兼容 OpenCode V2 的包结构、声明和一部分 API 语义。优先让插件作者复用业务实现。依赖 OpenCode 内部服务和事件顺序的插件留在 OpenCode 中执行，逐项移植可共享的能力。
5. 先用一个只读工具验证从安装到退出的完整隔离，再做写操作和原生 Hook。若某引擎无法隔离，保留它的普通聊天和可用的外围功能，拒绝需要隔离的扩展。

**发布条件**是用户在同一项目直接启动原生客户端，能看到的插件、技能、工具、指令、配置、历史和授权状态不会因为 Yuri 的扩展而改变。用户批准的项目文件编辑属于任务结果，仍会被其他客户端看到。若连项目改动也要隔离，需要另行选择独立工作区。本方案不自动创建工作区。

## 二、今天的执行路径

```mermaid
flowchart TB
  subgraph Host[项目所属 Yuri Gateway]
    R[Engine Routing] --> B[Builtin Engine 与 SQLite]
    B --> E[Engine Executor]
    P[YuriPluginHost] --> A[助理工具与渠道]
    P --> G[GUI 清单和资源]
    I[启动时安装托管 Skill]
  end
  subgraph Shared[用户原生 OpenCode 环境]
    O[共享服务与原生插件]
    C[OpenCode 配置及技能目录]
    C --> O
  end
  R --> O
  I --> C
  E --> W[隐藏的 OpenCode Worker] --> O
  E --> D[Claude Code / Codex / ACP / 其他 CLI]
  N[用户直接启动 OpenCode] --> O
```

当前有两处共享边界。OpenCode 和 Yuri 可能使用同一个配置目录，也可能使用同一份服务端会话。隐藏 Worker 仅控制 Yuri 界面中的可见性，无法证明原生客户端看不到它。

| 代码依据 | 已有能力或问题 | 设计影响 |
|---|---|---|
| `packages/gateway/src/server.ts:1162–1168`、`src/plugins/config-files.ts:30–34` | 非测试、非开发的本地或回环场景会向 OpenCode 配置下的 `skills` 目录安装托管 Skill | 先迁移存量安装与发现路径。普通测试环境会跳过这段代码 |
| `src/domains/gui-customization/session-skill.ts:219–298`、`src/domains/automation/scheduled-tasks-session-skill.ts:288–306` | 有托管文件标记、会话指令写入和辅助程序绑定 | 保留业务能力，替换投递位置。共享会话里的持久指令会影响之后进入的原生客户端 |
| `src/plugins/plugin-host.ts:71–96,230–248,562–586` | 已有原生工具、路由、渠道、驱动、GUI 和配置接口。原生插件要求同一 Effect 实例，兼容插件不能直接贡献宿主能力 | 扩展现有宿主，保留信任检查。Yuri 的安装与启停不能复用修改 OpenCode 配置的写接口 |
| `src/runtime/engine-routing.ts:237–278,361`、`src/runtime/drivers/service-turn.ts:34–54` | 切出或委派可能接管原记录，回切时借隐藏会话执行，能力声明沿用共享驱动 | 插件启用不能触发接管。已有接管会话也要按实际执行路径计算能力 |
| `src/runtime/engine-executor.ts:58–122`、`src/runtime/drivers/builtin-engine.ts:143–149` | 主要传递文本、图片、工具展示和审批。切换可回放历史，结构化 Skill 和 Agent 引用没有完整保留 | 输入要保留结构，历史与临时指令要分开 |
| `src/runtime/drivers/acp.ts:75`、`antigravity.ts:103`、`external-acp.ts:39–55`、`pi.ts:92–94` | 进程环境存在整份继承路径，ACP 目前传空 MCP 列表，pi 已有临时审批扩展示例 | 新增隔离启动器，复用协议驱动，复核环境继承与清理 |

本文其余 `src/` 路径相对 `packages/gateway`。设计不要求改模型协议、重写整个会话引擎、变更原 GUI SDK 或替换用户的模型服务商。

## 三、目标架构

```mermaid
flowchart TB
  subgraph Client[Yuri 客户端]
    U[原 Agent 与模型控件]
    GUI[现有 GUI 插件]
  end
  subgraph Host[项目所属 Host · Effect v4]
    P[★变更 YuriPluginHost] --> S[★新增 按范围解析插件和权限]
    U --> R[★变更 会话路由与请求受理]
    R --> S --> L[★新增 本轮执行计划]
    L --> D[★变更 Runtime Drivers]
    GUI --> M[★新增 Method 分发与鉴权]
    T[★变更 Tool 调用和审批] --> M
    D --> E[既有事件总线] --> H[★新增 只读 Hook 消费者]
    P --> M
  end
  subgraph Private[Yuri 私有执行环境]
    X[按需启动 Agent 子进程或私有服务]
    B[★新增 会话工具桥]
    X <--> B
  end
  D -->|已验证隔离| X
  B --> T
  D -->|原生请求透传| O[原 OpenCode 共享服务]
  Native[用户直接启动的客户端] --> O
  Native --> Other[用户独立的 Claude Code 或 Codex]
  classDef same fill:none,stroke:#808080
  classDef change fill:none,stroke:#d28b33,stroke-width:2px
  classDef fresh fill:none,stroke:#339768,stroke-width:2px
  class U,GUI,E,O,Native,Other,X same
  class P,R,D,T change
  class S,L,M,H,B fresh
```

用户直接启动的客户端没有通向工具桥的注册项、凭据或启动脚本。Yuri 也不监听这些客户端的会话来触发插件。共享服务事件须按已登记的 Yuri 操作来源过滤，无法证明来源的事件不投递给插件。仅凭会话 ID、目录或同一个系统用户不足以判定来源。

### 三种运行方式

| 方式 | 适用场景 | 可以做 | 不允许做 |
|---|---|---|---|
| 原生透传 | 既有 OpenCode 会话，用户直接管理的共享服务 | 保留原角色、模型、命令、插件。Yuri 侧执行显式命令、独立 GUI 方法、受理检查和可归因的观察 | 变更共享服务配置、注册常驻 Hook、写入持久隐藏指令、借原生历史存放桥接信息 |
| 私有扩展执行 | 用户选择需要模型调用工具或额外指令的插件，且驱动通过隔离测试 | 仅本次启动传入扩展，可运行独立 OpenCode 实例、CLI 或 ACP 会话 | 向外部现有进程附加扩展，修改用户原有线程或全局目录 |
| 受限执行 | 无法证明隔离或协议缺少对应能力 | 保留已验证功能，可显式调用 Yuri 命令并由用户决定是否向模型发送结果 | 将普通用户消息伪装成系统指令，或在强制 Hook 不可用时放行 |

启用插件默认不改变已有会话。共享 OpenCode 需要私有能力时，先告知会话边界，经用户选择后以可见历史创建 Yuri 私有分支。原记录保持可继续使用，私有分支不反向同步隐藏上下文。希望同一个原生线程同时拥有两套互不可见的行为，必须由上游提供按连接隔离且不持久化的扩展协议。目前不能承诺。

## 四、插件作者契约

一个安装包对应一个插件 ID，可以包含多个独立贡献。建议使用 `./yuri` 作为新入口，继续支持现有 `./gui-experimental`、`./rpc` 和 OpenCode Server 入口。只有显式安装到 Yuri 的包才能激活。项目里存在同名文件不会触发加载。

以下是提议的最小接口，实际开发时从已有 `YuriPlugin`、`YuriAssistantTool` 和 RPC 类型派生。字段名不代表已发布的 SDK。

```ts
type Feature = 'skill.read' | 'tool.call' | 'prompt.system.append'
  | 'prompt.developer.append' | 'native.tool.observe' | 'native.tool.block'

interface Contribution {
  id: string
  requires: readonly Feature[]
  optional?: readonly Feature[]
}

interface YuriExtension {
  id: string
  apiVersion: 1
  skills?: readonly (Contribution & { summary: string, resource: string })[]
  methods?: readonly (Contribution & {
    inputSchema: JsonSchema, outputSchema: JsonSchema,
    access: 'read' | 'write' | 'external', execute: Handler
  })[]
  tools?: readonly (Contribution & { description: string, method: string })[]
  hooks?: readonly (Contribution & { event: HookName, run: Handler })[]
  instructions?: readonly (Contribution & {
    channel: 'system.append' | 'developer.append' | 'context', resource: string
  })[]
}
```

`Handler` 在受信任的 Host 模块中返回 Effect。独立插件进程通过带版本和输入输出校验的消息调用。插件不能把闭包、Effect 实例或任意宿主对象跨进程传给另一端。安装时检查 API 版本、包内容摘要、权限申请、资源路径、方法引用、重复 ID 及依赖循环，失败时整版不生效。

| 贡献 | 所属方和语义 | 示例 |
|---|---|---|
| Skill | Yuri 管理说明、引用和资源。先给简短目录，选中后按需取正文。私有运行时支持原生注册时再投递 | 看板使用说明，按需加载字段定义 |
| Method | 具有输入输出契约的业务操作。GUI、调度器和 Tool 通过不同调用身份进入同一授权和执行逻辑 | `board.list`、`board.update` |
| Tool | 模型可见的名称、说明和参数。显式选择可开放的方法，名称冲突在注册时拒绝 | `taptable_list` 调用 `board.list` |
| Hook | 受理前检查、指令构造、工具执行前决策、执行后观察或结果处理 | 写操作要求审批，完成后记录耗时 |
| 指令 | 追加到真实支持的指令通道。记录插件来源、顺序、长度和摘要 | 编写看板时使用项目术语 |
| GUI | 沿用原页面和文件预览，按需调用 Method | 看板编辑和 `.eficy` 预览 |

例如 TapTable 有查询和更新两个方法，GUI 可以在用户手动编辑时调用更新。模型默认只看到查询工具。即使知道更新方法名，也不能通过通用 RPC 访问更新方法。要开放更新，插件显式提供对应 Tool，用户在项目范围授权，执行时再按策略确认目标和实际字段。不要提供给模型一个可调用任意 Method 的入口。

### Hook 的实际控制范围

| 扩展点 | 触发位置 | 可否阻断 | 失败处理 |
|---|---|---|---|
| `turn.before` | 网关收到用户输入，发往引擎之前 | 可拒绝本轮 | 必需规则异常则拒绝，保留草稿 |
| `instructions.compose` | 构建私有执行请求时 | 可追加已授权片段 | 必需通道缺失则在启动前报告，选配片段跳过并记录 |
| `tool.before` | Yuri 工具实际执行前 | 可拒绝或要求审批 | 校验失败、超时、拒绝均不得执行 |
| `tool.after` | Yuri 工具结果返回模型前 | 可过滤敏感结果，无法撤回已发生的写操作 | 返回明确失败，保留真实业务状态，禁止盲目重试 |
| `native.tool.before` | 终端实际提供的同步拦截点 | 仅在已验证的工具种类上可阻断 | 需要覆盖全部工具而只能看到部分时，拒绝启用该策略 |
| `turn.completed / failed / cancelled` | 现有事件总线 | 只观察 | 独立消费、按事件 ID 去重，失败不改变对话结果 |

同步决策放在执行路径上。日志、用量和通知订阅既有事件总线，沿用序号补偿，不对每个文本增量重复扫描插件。权限从 Host 策略、租户授权、项目范围、插件申请、当前调用者和引擎能力取交集。拒绝优先，插件只能收紧权限。输入被改写后重新校验并对最终参数审批。

系统指令按宿主固定约束、项目策略、用户显式启用的插件顺序合并，同序按插件 ID 排序。插件无权清空宿主指令。系统追加、开发者指令和普通上下文分开声明，不自动降级。模型遵循指令的程度不能作为安全控制。共享服务里的持久会话指令不满足临时注入要求。

### 调用与事件契约

复用现有事件总线。下表为插件侧投影，每条消息都由 Host 附加 `pluginID`、`revision`、`runID`、`sessionID` 和 `engine`。租户、项目、实例和真实调用者由已认证的连接解析，插件提交的同名字段不参与授权。无会话的 GUI 操作使用独立的用户操作 ID。默认不附带原始对话、完整工具参数或密钥。

| 方向 | type | 附加字段和返回值 |
|---|---|---|
| Gateway → 决策 Hook | `turn.before` | 输入 `messageID, skillIDs, attachmentKinds`，返回 `allow` 或 `deny` 及原因。读取正文需另授权限 |
| Driver → 工具分发 | `tool.call` | 输入 `callID, toolID, input`，按已授权目录定位方法。返回 `ok` 与结果或 `denied / failed / unknown` 及原因 |
| 工具分发 → 决策 Hook | `tool.before` | 输入 `callID, toolID, target, inputDigest`，返回 `allow / ask / deny`。必要时只投影获准查看的字段 |
| 工具分发 → 结果 Hook | `tool.after` | 输入 `callID, outcome, output`，仅交给获准处理结果的插件。输出校验失败不得把未过滤结果透传 |
| 事件总线 → 观察插件 | `turn.completed / failed / cancelled` | `eventID, sequence, startedAt, endedAt, usage?, errorCode?`，按订阅进度确认，不得重新触发业务方法 |

原生工具事件额外带 `origin` 和 `phase`。`phase=observed` 只能展示或统计，只有驱动能暂停真实执行并等待决策时才发布 `phase=blocking`。同一次调用从工具桥和原生输出重复上报时，以工具桥的调用记录为准。

## 五、一轮请求如何执行

```mermaid
sequenceDiagram
  participant U as Yuri 客户端
  participant H as Gateway
  participant P as YuriPluginHost
  participant D as Runtime Driver
  participant A as 私有 Agent
  U->>H: 发送输入和结构化 Skill 引用
  H->>P: 按租户、项目、执行端、权限解析贡献
  P-->>H: 返回本轮固定版本和必需能力
  H->>D: 检查隔离方式、协议和当前线程
  alt 缺少必需条件
    D-->>H: 返回不支持的能力和原因
    H-->>U: 保留输入，拒绝本次扩展执行
  else 条件满足
    H->>P: 执行受理规则，构造临时指令
    D->>A: 传入本轮工具和指令
    A->>D: 请求调用已注册工具
    D->>H: 提交工具名、调用 ID、参数
    H->>P: 验证作用域、Schema 和审批策略
    opt 需要用户确认
      H->>U: 展示实际目标和变更
      U-->>H: 同意或拒绝
    end
    alt 获准
      H->>P: 调用对应 Method
      P-->>H: 返回校验后的结果或产物引用
      H-->>A: 经原调用通道返回结果
    else 被拒绝
      H-->>A: 返回拒绝，不执行业务方法
    end
    A-->>H: 完成或取消
    H->>H: 撤销授权、释放资源、发布结果事件
  end
```

计划在请求受理时绑定插件版本、输入引用和授权上限。排队消费时仍遵循会话当前执行端的既有规则，重新检查权限、可用能力和撤销状态。禁用插件立即撤销新调用权限，不能靠旧队列或恢复线程继续调用。版本失效时提示重新确认，禁止悄悄改用新实现执行写操作。

### Effect v4 如何落地

- Gateway 当前固定 `effect@4.0.1`。沿用 `Context.Service` 和 `Layer` 组织宿主、执行计划、调用分发与驱动。保持受信任插件与宿主使用同一 Effect 实例。第三方插件通过独立协议接入，插件作者可以使用普通异步函数。
- Host 生命周期负责读取并解析安装清单。插件版本生命周期负责注册和注销。每轮 `Scope` 通过 `acquireRelease` 管理临时目录、工具桥、私有进程和事件订阅。取消时先撤销调用权，再终止进程树并清理资源。宿主意外退出后，下一次启动仅清理带所有权记录的过期资源。
- 启动、握手和同步 Hook 分别设上限。模型推理不设固定总截止时间。流式回复沿用现有路径，插件观察者有独立背压和队列上限。没有启用插件时，不扫描目录、不新建进程、不创建工具桥。
- 缓存只保存不可变的声明和编译结果。键包括 Host 实例、租户、项目、插件版本、权限版本及驱动协议版本。授权、审批结果、临时连接和密钥不进入跨会话缓存。变更通过现有事件失效，冷启动再读取权威状态。

## 六、各 Agent 的实现边界

下表是候选路径。帮助信息或 Schema 中存在某字段，只证明可以继续做实验。通过实际工具调用、恢复和隔离测试后才向用户声明支持。

| Agent | 首选接入路径 | 必须实测的限制 |
|---|---|---|
| OpenCode 共享服务 | 保持用户原生插件与会话。Yuri 处理自身命令、GUI、方法和有来源证明的观察事件 | 官方接口有实验性会话指令写入，不能假定只对 Yuri 连接有效。禁止共享服务全局注册和临时写后删除 |
| OpenCode 私有运行时 | 独立实例或 SDK 环境按版本加载受信任的 V2 插件适配层 | 必须证明配置、注册、数据库、历史、插件状态和凭据写入隔离。复用原角色、模型配置需要逐项验证，不能直接复制整个用户目录 |
| Claude Code | 本机 `2.1.317` 具有 `--mcp-config`、`--settings`、`--plugin-dir`、`--append-system-prompt` 和打印模式 `--no-session-persistence`。优先临时工具桥和指令追加 | 验证流式 JSON、审批与临时 Hook 共存。禁用持久化会失去原生恢复，改用隔离存储或可见历史回放。检查自动记忆、日志与指令快照。不可默认清空用户 MCP |
| Codex | 本机 `0.172.0` 的稳定 app-server 协议有 `developerInstructions`、`config`，新建线程有 `ephemeral`。优先验证临时线程与进程级工具配置 | `dynamicTools` 仅在实验版 `ThreadStartParams` 中出现，两版 `ThreadResumeParams` 均未见。单独验证调用回传和恢复，不能把 developer 指令当作 system，也不能覆盖原有 instructions |
| Antigravity、Gemini CLI、Command Code、Cursor CLI、DeepSeek Harness、自定义 ACP | 在 `session/new` 和支持的恢复路径传入当前会话的 `mcpServers`，先验证 stdio | 每个实现分别握手并实际调用探针。忽略字段、只在新建时生效、恢复丢工具都应降级。ACP 工具事件不证明能阻断内部工具 |
| pi | 复用当前 `--extension` 临时审批模式，扩展注册前确认加载成功 | 确认扩展只作用于当前进程，验证权限顺序、缓存和历史路径 |
| omp、Amp、Devin、Grok Build | 先交付 Yuri 侧显式命令、可归因事件、经授权的可见上下文 | 各自验证独立参数、工具回传、指令层级与持久化行为。缺少证明时不提供原生拦截或模型自主工具调用 |

统一选路顺序为已验证的原生动态工具、已验证的会话 MCP、用户显式调用的 Yuri 命令。最后一种需要用户主动操作，能力列表必须区分。模型目录查询、登录检查、补全和打开选择器不启动插件或创建带权限会话。

## 七、原生客户端零侵入

### 必须保持的边界

| 范围 | 执行规则 | 失败时 |
|---|---|---|
| 安装 | 仅写项目所属 Host 的 Yuri 私有数据目录。下载、解包、启停、升级和卸载均不写原生配置或项目发现目录。禁止全局包、Shell 包装、PATH、后台常驻 Hook | 安装失败只回滚 Yuri 自己的目录 |
| 进程 | 使用绝对可执行文件路径、最小环境和独立注册端点。凭据由 Host 受控代理或官方授权渠道提供，避免把全部环境、登录目录和令牌交给插件 | 无法复用授权时明确提示需要独立授权，不自动复制或更新原生凭据 |
| 存储 | 隔离线程、历史、自动记忆、指令快照、日志、缓存、临时文件、守护进程和单例锁。只设置临时配置目录不能证明隔离 | 检测到共享写入则禁用扩展路径，保留原生透传 |
| 项目 | 扩展不得写入 `AGENTS.md`、`CLAUDE.md`、`.mcp.json`、`.claude`、`.codex`、`.opencode` 等发现位置。普通业务写入按用户批准范围执行 | 对声明需要强制隔离的扩展，无法限制文件访问的宿主不得执行其代码 |
| 传输 | 优先继承管道或私有 IPC，工具桥只接收已登记实例的请求。需要临时连接时使用短期、窄权限、可撤销授权。禁止将长期凭据放入提示词、命令行、模型可读文件、URL 或日志 | 连接丢失、租约过期、实例变更立即拒绝 |
| 恢复与分叉 | 历史只保存用户可见输入、结果、工具摘要、产物引用和必要的版本信息。恢复时重新授权。分叉、委派和跨 Host 不复制旧凭据或隐藏指令 | 线程绑定旧工具或旧提示词时开启新隔离线程，按可见历史恢复 |

**独立子进程不等于安全沙箱。** 同一用户权限下的任意插件代码仍可能读写原生目录。首版只允许受信任的宿主代码和经校验、无任意执行能力的声明式扩展。第三方可执行插件必须在具备文件、网络、进程权限限制的独立环境运行，按平台分别验收。没有有效隔离的系统禁用这一类插件。用户安装授权不能替代隔离。

安装到远程 Host 的插件由远端解析和执行，桌面只接收投影后的目录、审批和结果。插件不自动同步到其他机器。子代理权限不得超过父任务授权与目标 Host 策略的交集。Fleet 的 Host 级授权沿用实例归属，单次工具租约只限制本次调用范围。

### 并发、取消和写操作

一次调用由租户、Host 实例、逻辑会话、轮次、插件版本、工具调用 ID 和参数摘要共同识别。重复投递复用已记录结果。对外部写操作，若服务端没有幂等支持且调用结果未知，保留未知状态并查询业务记录，不能自动重发。取消不能撤销已发生的外部操作。

### 存量迁移

1. 先清点由 Yuri 管理的旧 Skill、指令条目及辅助程序引用。迁移前不改原生目录。新安装和全新配置从第一天起只使用私有路径。
2. 在临时副本中验证新旧实现的项目管理、调度、Fleet、远程连接和 GUI 能力。达到同等能力或明确报告受限项后，再切换默认路径。
3. 停止自动安装、更新和向共享会话写入扩展。既有用户自己安装的 OpenCode 插件继续原生运行。Yuri 的“禁用”只影响 Yuri 调用，不能替用户在原生环境卸载。
4. 对旧的全局残留提供独立、可预览和可撤销的清理操作，需用户明确授权。只处理标记、来源、内容摘要均匹配的文件。用户编辑过、来源未知或正在被其他进程使用的内容保留。未清理前报告历史残留，不承诺旧环境已经完全隔离。
5. 回滚只停用私有桥和插件版本，保留用户历史及配置。任何版本回退都不得重启全局安装路径。

## 八、OpenCode 兼容范围与存量插件

| 兼容层 | 实施方式 | 明确边界 |
|---|---|---|
| 包和资源 | 读取已授权包的清单、GUI、Skill 文档、Schema、RPC 契约 | 不执行未知模块来探测能力。RPC 契约本身不包含业务实现 |
| 双入口 | 同一包共享业务函数，分别提供 OpenCode 与 Yuri 注册入口 | 每次调用只有一个执行所有者，防止重复加载、重复记账和重复写入 |
| V2 子集适配 | 对明确支持的 `setup`、注册、存储、注销和事件子集做版本化适配，在隔离环境运行兼容测试 | `ctx.*.transform` 可能依赖注册顺序、目录状态或上游私有服务。未支持的必需 API 明确报错，禁止返回空实现冒充成功 |
| 原生专属 | Provider 鉴权、模型路由、内部上下文改写、原生工具钩子、TUI 等留给对应运行时 | 不能向所有 CLI 透明移植。需重写为平台贡献或继续在原生环境使用 |

**首批迁移建议**基于上一轮实测的九个外部插件。六个 GUI Bundle 可读取，仅证明资源通路。以下均为迁移建议，不代表业务操作已经通过验证。

| 插件 | 建议迁移内容 | 保留的限制 |
|---|---|---|
| eficy | 模板获取和校验做成只读 Method 与 Tool，复用文件预览 | 未获得目标端 Tool 能力时只提供显式命令 |
| TapTable | 查询先开放，更新单独授权和审批，GUI 复用方法 | 防止调度、GUI 和模型重复写入 |
| WeCom | 查询与外发分离，保留既有审批和发送通路 | 不能把内部 RPC 全量开放给模型 |
| Magpie Providers | 生图、视频等可独立调用的服务转为有权限的工具 | 模型 Provider 和鉴权仍由对应引擎控制 |
| Free ASR | 继续由 Yuri 语音服务提供，维持现有客户端直连要求 | 不把音频流送给通用 Agent 工具桥 |
| Agent Tracker、WakaTime | 订阅 Yuri 轮次、工具及用量事件，标明原生或估算来源 | 缺少用量时显示未知，不能填零。原生隐藏事件不可补造 |
| Paseo、OpenCode Profile | 先审计实际入口和副作用，再决定是否拆出共享部分 | 在证明兼容前保留原生执行 |

## 九、与原有 Agent 功能的关系

| 需求 | 责任模块 | 插件方案能解决到哪一步 |
|---|---|---|
| `@skill`、自定义命令、插件工具 | 结构化输入、插件宿主、适配器 | 可统一解析、授权和路由。实际注入通道取决于驱动 |
| `/delegate` 与自主子任务 | Gateway 委派服务 | 将现有委派逻辑注册为 Tool 后，具备工具调用能力的主 Agent 可自主调用并接收结果。深度、并发、取消和写冲突由宿主管理 |
| `/fork`、跨引擎接力 | 会话历史 | 复制可见历史并重建扩展计划。无法复制第三方隐藏推理、执行中的工具或私有插件内存 |
| `/btw`、下一条建议 | 会话临时生成接口 | 仍须实现独立、无主历史写入的 `generate`，默认不开放有副作用的 Tool |
| `/compact`、`/undo`、`/redo` | 会话协议、队列和工作区快照 | 仍须补受理回执、压缩状态和文件恢复。Hook 无法代替文件快照 |
| `/goal`、后台自动化 | 目标与事件服务 | 可复用 Method 和事件，持续执行、恢复和终止条件仍由宿主负责 |

## 十、实施顺序和验证标准

### 先验证四个可能推翻方案的假设

| 实验 | 操作 | 通过条件 | 不通过时的决策 |
|---|---|---|---|
| A 原生零侵入 | 在带真实配置结构的隔离测试账号下记录原生基线，同时用 Yuri 与原生 CLI 打开同一项目。分别在启用、调用、取消、崩溃、重启、卸载后比对 | 原生侧始终没有 Yuri 探针。配置、技能目录、可恢复历史、自动记忆、服务注册和插件清单无额外变化。排除原生自身正常写入须有空白对照 | 禁止该引擎的私有扩展路径，排查实际写入位置 |
| B 共享 OpenCode | 原生客户端与 Yuri 同时连接共享服务，分别发消息，开启一个只读观察插件。再用私有实例测试真 Hook | 原生请求不触发 Yuri 插件，私有指令不进入原生会话。原服务 `/btw`、`/fork`、角色、模型和原插件仍可用 | 共享路径仅保留直接可归因操作，禁止按会话粗略订阅 |
| C 跨 Agent 工具 | 同一个只读探针返回临时随机值，仅通过工具可读。Claude、Codex、agy 分别执行新建、恢复、切换、拒绝、禁用后重试 | 工具调用记录、返回值、模型回复和实际执行次数一致。每次恢复都重新验权，禁用后旧线程不能调用 | 记录版本和失败阶段，仅提供已验证的显式命令或外围 Hook |
| D 指令与工具阻断 | 测试引擎在受控端点核对指令所属通道。对沙箱测试工具提交一次拒绝、一次同意，并模拟重放 | 验证真实请求层级和顺序，不靠模型自述。拒绝产生零写入，同意只执行一次。第三方内置工具另测 | 无法观测真实层级时标为未验证。不能强制阻断则不开放强制策略 |

所有测试按操作系统、CLI 版本、协议版本、登录方式和新建或恢复分开记录。优先 macOS 与 Linux，Windows 单独验证子进程、临时目录权限和异常退出。SSH 和中继至少各跑一次真实跨机。手机侧验证目录归属、审批、取消和结果回显。只做本机双进程或 GUI 加载不能替代以上验收。

性能比较使用同一 Host、项目和模型，在无插件、仅观察、启用工具三种状态下测冷启动、首个文本事件、工具往返、峰值内存和进程残留，记录中位数与 P95。无插件路径要求新增 CLI 启动、插件网络请求、逐增量插件扫描均为零。尚无实测数据，不预设提升比例。

### 交付阶段

| 阶段 | 交付 | 进入下一阶段的条件 |
|---|---|---|
| P0 | 非测试启动路径审计、四项隔离实验、每个驱动的能力清单 | 能说明每一处写入的归属和原生客户端对照结果 |
| P1 | 私有安装目录、权限、版本、只读 Method、工具桥、Skill 和外围 Hook | 同一个只读工具在至少两个不同协议的引擎中真实调用，原生对照通过 |
| P2 | 迁移 Yuri 内置 Skill、定时任务、Fleet，接入私有 OpenCode 和分级指令 | 存量能力回归通过，停止自动全局安装，旧环境有清理和回滚路径 |
| P3 | TapTable 测试写操作、委派工具、按版本适配 OpenCode V2 子集 | 拒绝、取消、重放、故障恢复、跨租户隔离通过，审批不可绕过 |
| P4 | 扩展其余终端、跨机和多平台验证，按驱动和插件分别灰度 | 只发布已通过组合。任一扩展可单独停用，保留基础对话 |

### 建议改动位置

| 位置 | 变更 |
|---|---|
| `src/plugins/plugin-host.ts`、`src/plugins/plugin-config.ts` | 保留原生与兼容插件信任边界，分离 Yuri 私有安装和原生配置管理 |
| `src/plugins/` 新增执行计划、权限分发、工具桥及 V2 适配模块 | 将方法、工具、Hook 和指令按调用者归属组织。避免扩充 `server.ts` 业务逻辑 |
| `src/server.ts`、`src/domains/gui-customization/session-skill.ts`、`src/domains/automation/scheduled-tasks-session-skill.ts` | 替换自动全局安装、共享会话持久指令及长效辅助程序投递 |
| `src/runtime/agent-turn.ts`、`engine-routing.ts`、`engine-executor.ts`、`drivers/builtin-engine.ts` | 保留结构化输入、按执行路径解析能力、区分可见历史和临时执行上下文 |
| `src/runtime/drivers/` | 复用现有执行驱动，加入隔离启动、工具注册确认、事件归一化、授权撤销和清理 |
| `src/domains/automation/`、`src/domains/remote-delegation/` | 按执行来源订阅、去重，委派到目标 Host 后重新计算权限 |
| `packages/nsh`、`packages/ui` | 现有插件设置展示来源、权限及不支持原因。保留现有 Agent 和模型选择交互 |

### 风险和停止条件

| 风险 | 停止条件与处置 |
|---|---|
| 原生状态被污染 | 任意新增全局注册、原生可见的私有线程或跨客户端触发都阻断该路径发布 |
| 兼容插件越权 | 未经隔离不得执行第三方代码。发现未授权方法或跨租户资源访问则撤销该插件版本 |
| 上游协议变化 | 未知版本重新探测，禁止继承旧版的强制拦截结论 |
| 双重执行和副作用 | 相同调用在原生与 Yuri 同时执行时停用重复注册，核对业务记录后恢复 |
| 私有运行时成本 | 保持按需创建、空闲释放，缺少容量时明确拒绝新增私有会话，不退回共享环境泄漏扩展 |

## 十一、核验依据

- [OpenCode V2 插件入口](https://opencode.ai/docs/build/plugins)、[Server](https://opencode.ai/docs/build/plugins/server)、[RPC](https://opencode.ai/docs/build/plugins/rpc)、[OpenAPI](https://opencode.ai/docs/openapi.json)。公开文档与实际运行版本可能不同，按部署版本复核实验接口。
- [Effect v4 Layers 与资源管理](https://effect.website/docs/v4/requirements-management/layers)。当前代码的版本见 `packages/gateway/package.json`。
- [Codex app-server 协议](https://github.com/openai/codex/tree/main/codex-rs/app-server)、[Claude Code CLI](https://code.claude.com/docs/en/cli-reference)、[ACP 会话建立](https://agentclientprotocol.com/protocol/session-setup)、[MCP 规范](https://modelcontextprotocol.io/specification)。
- 本轮核对本机 Claude Code 帮助、Codex 稳定版与实验版导出 Schema、Gateway 源码和公开文档。未安装插件、改写原生配置、启用全局 Hook 或执行上述四组原型实验。
