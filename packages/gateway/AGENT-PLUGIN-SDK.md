# Yuri Agent 插件 SDK

`src/plugins/agent-sdk.ts` 供 Gateway 内受信任的代码显式导入。它不扫描项目、解析包名、执行安装脚本或动态导入文件。`setup` 和业务函数拥有宿主进程权限，禁止从请求参数、上传包或项目配置获取实现。声明式安装走 `agent-package.ts`，不得把它转成脚本入口。

## 定义和注册

在 Gateway 启动参数 `pluginHostOptions.agentDefinitions` 中传入受信任的定义数组即可交由宿主管理激活和退出清理。指令项 `content` 可以是固定字符串，也可以是异步函数 `async event => string`。动态函数只在支持声明通道的私有轮次运行，可读取当前引擎、会话、消息和显式选择的技能 ID。单次执行上限 5 秒，调用方可通过 `event.signal` 取消，返回值上限 16384 个 UTF-16 码元。声明 JSON 包只接受固定文本。`yuri:agent-plugin-turn` 事件记录轮次 ID、引擎、耗时和结果，不含模型输入和工具参数。

以下示例以 `src/plugins/` 为相对路径。嵌入分发包的宿主可用 `import { Plugin, startGatewayServer } from '@yuriai/web'`，再调用 `startGatewayServer({ pluginHostOptions: { agentDefinitions: [status] } })`。`Plugin.define` 只声明插件。手动管理生命周期时，每个宿主实例分别调用 `Plugin.activate`，得到符合 `agent-contract.ts` 的 `plugin` 和异步 `dispose`。

```ts
import { Plugin } from './agent-sdk.ts';

export const status = Plugin.define({
  id: 'board', name: 'Board', version: '1.0.0', engines: ['codex'],
  setup(ctx) {
    ctx.register({
      methods: [{
        id: 'status', access: 'read',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        async execute(_, scope) {
          scope.signal.throwIfAborted();
          return 'ready';
        },
      }],
      tools: [{ name: 'board_status', description: 'Read board status', method: 'status' }],
    });
  },
});
```

在 `setup` 中仅调用一次 `ctx.register`，可一并提供 `skills`、`methods`、`tools`、`instructions` 和 `hooks`。声明由 `assertAgentPlugin` 校验。`engines` 表示插件申请的适用引擎，引擎实际可用性还取决于宿主和驱动。每次改变实现须更新版本。

```ts
const active = await Plugin.activate(status);
try {
  registry.register(active.plugin, 'native');
  await serveUntilShutdown();
} finally {
  await active.dispose();
}
```

这里的 `registry` 和 `serveUntilShutdown` 由宿主提供。也可以将 `active.plugin` 放入已受信任的 `YuriPlugin.agent`，要求与原生清单的 ID 和版本一致。两种入口只选一个。注册失败时立即清理，正常关闭时先停止调度并关闭该实例的注册表，再清理插件。`dispose` 不会删除注册表记录或持久授权。调用工具应经过注册表的参数校验、项目授权、审批和去重。

申请资源后立即用 `ctx.onDispose(fn)` 登记清理。`setup` 还可以返回一个清理函数。激活失败会回滚已登记的清理函数。卸载时先中止 `ctx.signal`，再按登记逆序执行全部清理，失败汇总为 `AggregateError`。多次调用 `dispose` 共享同一结果。已保存的方法和 Hook 拒绝新调用。运行中的方法需响应合并了调用和卸载信号的 `scope.signal`，Hook 使用原始事件信号。中止无法撤销已完成的写入。

## OpenCode V2 Promise 插件子集

依据 [V2 插件入口](https://opencode.ai/docs/build/plugins) 和 [Server 插件 API](https://opencode.ai/docs/build/plugins/server)。只传入已审查、已静态导入的默认导出。以下 `boardV2` 是宿主代码中已有的受信任模块。

```ts
import boardV2 from './board-v2.ts';
import { Plugin } from './agent-sdk.ts';

const definition = Plugin.fromOpenCodeV2(boardV2, {
  name: 'Board', version: '1.0.0', engines: ['codex'],
  access: { board_status: 'read' },
  options: { mode: 'summary' },
});
const active = await Plugin.activate(definition);
```

| API | 支持范围 |
| --- | --- |
| `id`、`setup(ctx)` | 支持同步或异步初始化及返回的清理函数。双入口对象的 V1 `server` 不调用。只提供 `effect` 的插件拒绝激活 |
| `ctx.options` | 每次激活复制宿主给定的 JSON 选项 |
| `ctx.storage.get/set/remove` | 仅宿主显式提供隔离的持久存储时可用。宿主按实例、租户、插件和所需项目范围隔离。缺失时访问即报错，未实现 `scan` |
| `await ctx.tool.transform(editor => …)` | 仅初始化期间接受同步、无返回值的回调。只开放 `editor.add({ name, description, input, execute })`。同名冲突报错，禁止覆盖原生工具 |
| `input`、`execute(input, context)` | 输入为 Yuri 校验器支持的对象 JSON Schema。上下文只提供 `sessionID`、`messageID`、`signal`。仅接受 `{ content: string }`，将文本作为方法结果 |
| `await registration.dispose()` | 幂等撤销这次新增的工具。初始化完成前撤销的工具不进入目录。之后撤销会拒绝后续调用，已注册的静态目录需由宿主重建才能移除该条目 |

宿主必须按工具原名声明 `read`、`write` 或 `external`，缺少授权映射时激活失败。工具名直接用作方法 ID。禁止按插件自报权限自动授权。`options.namespace`、`freeform`、Effect Schema、结构化结果、`context.progress`、动态重载、事件订阅、会话 Hook、Provider、鉴权与原生权限 API 均未实现。访问不支持的 API 或提交不支持的字段会在相应阶段抛错。执行时才访问的能力只能在调用时发现，涉及写入的实现应事先审查，失败后不得自动重试。

## 已验证范围

`bun run --cwd packages/gateway test -- agent-sdk.test.ts agent-registry.test.ts agent-package.test.ts` 覆盖注册、拒绝、清理和真实注册表调用。另以工作区已有的 `@opencode/plugin` 2.2.1 `Plugin.define` 导出验证了适配和卸载。

macOS 上用 OpenCode CLI 2.6.7 的 `--standalone` 启动两个对照进程，替换完整环境并分别指定 HOME、XDG 和临时目录。两者使用同一空工作目录和各自的临时配置。私有实例能重新读取插件存储、通过 `ctx.tool.list()` 看到探针并执行退出清理。对照插件未看到探针，对照会话列表未出现私有会话，数据库文件分开。单独运行 `api plugin.list` 曾返回空列表，实验采用 `run` 触发实际插件初始化。

实验使用不可用的测试模型，未验证真实模型调用、凭据隔离、项目配置自动发现、崩溃恢复或其他系统。独立进程仍有同一系统用户的文件权限。此结果不足以开放 OpenCode 私有扩展执行，尤其不能据此加载第三方代码或将插件写入共享服务。
