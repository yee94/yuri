# Yuri Agent 声明式插件 SDK v1

[项目指南示例](examples/agent-package.json) 声明了一个技能、一段上下文和一个只读工具。工具 `project_checklist` 接受 `{}`，每次返回检查表的新副本。示例中的 `codex` 仅表示插件申请的目标引擎。Host 另行决定项目授权和引擎能力。

## 编写 JSON 包

必填字段为数字 `apiVersion: 1`、`id`、`name`、`version` 和非空的 `engines` 数组。其余可选数组如下。所有层级的未知声明字段都会导致整包被拒绝。

| 字段 | 每项的内容 |
| --- | --- |
| `skills` | `id`、`summary`、`content`。正文直接写在包内 |
| `methods` | `id`、`access: "read"`、`inputSchema`、`outputSchema`、`result`。输入根类型必须是 `object`，静态结果在解析时校验 |
| `tools` | `name`、`description`、`method`。`method` 精确引用本包内的方法 ID |
| `instructions` | `channel` 取 `system`、`developer` 或 `context`，另需 `content` 和布尔值 `required` |

包不接受 `execute`、`hooks`、外部资源、模块入口或启动命令。方法不替换模板、不读取环境、不执行输入。技能和指令会影响模型行为，启用前应审阅内容。

ID 和引擎名最多 64 个字符，可用英文字母、数字、下划线和连字符，允许用点分隔非空段。工具名不允许点。每类名称分别唯一。版本号最多 64 个字符，以英文字母、数字或下划线开头，其余位置还可使用 `.-+`。

每个贡献数组及引擎列表最多 128 项。名称、技能摘要、技能正文、工具描述、指令正文上限依次为 128、2048、65536、4096、16384 个 UTF-16 码元。文本不能全为空白或含 NUL。

## 支持的 schema

每个节点必须指定单个 `type`，可附 `description`（最多 4096 个 UTF-16 码元）。不做类型转换。未列出的关键字如 `$ref`、`pattern`、`oneOf` 会在注册阶段被拒绝，即使对应字段可选且调用时缺省。

| `type` | 约束 |
| --- | --- |
| `object` | 可选 `properties`、`required` 和布尔值 `additionalProperties`。必填项须在 `properties` 中声明且不重复。默认允许额外字段，建议显式设为 `false` |
| `array` | 必须有 `items`，可指定 `minItems`、`maxItems` |
| `string` | `minLength`、`maxLength` 按 Unicode 码点计数 |
| `number`、`integer` | `minimum`、`maximum` 包含端点。仅接受有限数，整数须在安全整数范围内 |
| `boolean`、`null` | 仅匹配对应类型 |

标量可使用非空、无重复且每项满足当前约束的 `enum`。包、独立 schema、单次输入和输出各自限紧凑 JSON 的 UTF-8 大小 256 KiB、16384 个值节点、32 层深度（根为 0）。禁止 `__proto__`、`constructor`、`prototype` 键和同名 ID 段。边界仅接收普通 JSON 数据。

## Host 接入

[agent-package.ts](src/plugins/agent-package.ts) 提供三个内部入口。校验失败会抛错，调用方应拒绝该版注册或本次调用，避免透传未校验结果。

- `parseAgentPackage(raw)` 接收已解码的 JSON 对象，返回 [AgentPlugin](src/plugins/agent-contract.ts)。持久化时保存原始声明，重新加载时再次解析。
- `assertAgentPlugin(plugin)` 检查受信任的宿主插件。内部契约不带 `apiVersion`，使用 `execute` 函数，允许 `read`、`write`、`external` 和契约列出的 Hook。校验不会执行函数，也不能证明函数行为安全。仅宿主信任的实现可以使用此入口。
- `assertPluginValue(schema, value)` 用于分发前检查输入、返回前检查输出。受信任方法可省略 `outputSchema`，此时没有方法声明的输出类型保证。调用方仍须执行权限、审批、取消及结果传输限制。
