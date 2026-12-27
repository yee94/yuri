# Yuri 私有 Agent 插件

插件包属于执行项目的 Host。安装后默认关闭，按项目启用。原生客户端继续使用原有配置。Gateway 启动不向原生技能目录安装文件，也不对共享 OpenCode 会话写入 Yuri 指令。

## 准备独立账号

Host 进程通过 `YURI_PRIVATE_CREDENTIALS_FILE` 引用专用 JSON 文件的绝对路径。使用当前用户所有、权限 `0600` 的普通文件，保存在受信任目录，禁止链接和共享文件。只配置需要的引擎。不要把实际凭据放进项目、插件、命令行或日志。下列字段仅示意格式。

```json
{
  "version": 1,
  "engines": {
    "codex": { "apiKey": "<独立凭据>", "baseURL": "https://example.org/v1" },
    "claude-code": { "apiKey": "<独立凭据>", "baseURL": "https://example.org" },
    "pi": { "apiKey": "<独立凭据>", "baseURL": "https://example.org/v1", "model": "example" },
    "opencode": { "apiKey": "<独立凭据>", "baseURL": "https://example.org/v1", "model": "provider/example" }
  }
}
```

允许 HTTPS 或回环 HTTP，拒绝 URL 用户信息、查询参数和片段。私有 OpenCode 可以用 Host 变量 `YURI_PRIVATE_OPENCODE_BIN` 指定可执行文件绝对路径，无需改全局 PATH。该变量仅用于私有分支。普通 OpenCode 继续连接原服务。

| 已验证 macOS CLI | 投递方式 | 限制 |
|---|---|---|
| Codex 0.172.0 | 临时线程、动态工具、developer 指令 | Responses 端点，动态工具使用实验协议，拒绝必需 system 追加 |
| Claude Code 2.1.317 | 打印模式、临时 stdio MCP、system 追加 | Anthropic 兼容端点，私有会话不使用原生恢复 |
| pi 0.84.1 | 临时扩展与 system 追加 | Chat Completions 兼容端点，使用默认或 `yuri/<model>` |
| OpenCode 2.6.7 | 私有 ACP、MCP、system 指令 | 需要精确匹配的模型。`GET /models` 匿名应返回 401 或 403，认证后返回包含模型 ID 的目录。公开目录不能证明凭据有效，暂不放行 |

资格检查不提交模型请求。可用标记不保证订阅、额度或上游模型授权。其他平台、版本和未通过独立认证实验的执行端不对用户开放私有扩展。普通终端聊天入口保留。独立 HOME 和专用进程只隔离常规配置与存储，不提供操作系统沙箱。同一用户权限的进程仍能访问该用户的文件，仅在受信任的 Host、工作区和 CLI 下使用。

## 安装和使用

Yuri 私有插件由所属 Host 通过下方管理接口安装和按项目授权。原生设置沿用已有插件列表和详情。管理请求需要已认证的客户端、配对凭据或登录 Cookie。匿名回环访问不能管理插件。安装包示例见 [project-guide](examples/agent-package.json)。插件版本更新会撤销该实例全部项目上的旧授权，重新确认后才启用。只接受声明 JSON，禁止上传可执行插件。

启用后，受支持的外部 Agent 在新一轮请求中获得授权能力。普通 OpenCode 会话的 `/fork`、角色切换和模型切换仍由原服务处理。通过 Agent 菜单切换到其他执行端时，网关在原会话 ID 下接续历史，无需手动创建分支。已有隔离会话的分支保留隔离环境。临时扩展不保留原生线程，每轮从可见历史恢复。插件版本和授权在受理时固定，禁用会中断正在使用它的轮次，旧队列不会继承新授权。

内置 `yuri-operations` 提供项目、计划任务和已连接的 Fleet 等方法，`yuri-gui` 提供 GUI 开发知识，`yuri-delegate` 提供模型可调用的子任务。`yuri_skill_load` 按 ID 获取当前授权的技能全文。子任务只能在独立环境执行，不继承父任务插件权限，不允许递归委派。写入与外部操作仅接受当次审批。拒绝、取消和重复投递不会重新执行已登记的写操作。已发生的外部副作用不能通过取消撤回。

## 接入契约

外部 Agent 会话受理第一条带插件授权的执行请求后，该会话和后续分支持续使用独立环境。停用插件会移除工具和指令，后续会话续接及压缩仍需独立凭据，以免历史写入原生配置。停用后新建会话可回到普通执行路径。

下表路径以 `/api/yuri/agent-plugins` 为根。GET 使用查询参数，POST 使用 JSON。`directory` 必须是所属 Host 的工作区或已登记的本地项目根目录。`revision` 是服务端返回的版本摘要。安装和卸载以 Host 实例为单位，启停以项目为单位。

| 方法与相对路径 | 参数 | 返回 |
|---|---|---|
| GET 根路径 | `directory` | `data` 清单和 `capabilities.privateOpenCode` |
| POST `/install` | `directory, manifest`，更新时带旧 `revision` | 安装记录 |
| POST `/enable` | `directory, id, revision, enabled` | 当前项目启停记录 |
| POST `/uninstall` | `directory, id, revision` | `data.removed` |
| POST `/api/session`（独立客户端接口） | `privateOpenCode: true` 和匹配独立凭据的模型 | 新建隔离会话，不读取或复制已有会话 |

受信任实现由 Host 启动参数 `pluginHostOptions.agentDefinitions` 显式注册，生命周期由 Effect 资源作用域管理。`agentIntegrations` 可绑定 Eficy 的两个工具函数和 TapTable RPC，写能力还需 `allowWrites` 并单独启用写插件。不会自动导入用户目录中的 Server 脚本。参考 [SDK](AGENT-PLUGIN-SDK.md)、[声明格式](AGENT-PACKAGE.md) 和 [业务适配](src/plugins/agent-integrations.ts)。OpenCode 兼容层只接收已实现的 API 子集，不接管 DIY Provider、TUI 或第三方原生工具。

旧全局 Skill 的检查、备份与恢复见 [legacy-skills.ts](src/domains/gui-customization/legacy-skills.ts)。只允许在用户确认且能证明无占用时处理标记和内容摘要均匹配的文件。不会自动移除旧共享会话中的指令。配对链接需要可信 UI 直接接收，未连接该能力时私有工具不提供配对。

## 复验

`bun run --cwd packages/gateway test:agent-plugins` 使用实际 Codex 与 Claude Code 和临时回环模型端点，验证受理、工具调用、错误、撤权、原生对照及卸载。`bun run --cwd packages/gateway test` 执行 Gateway 回归。可选真实 CLI 测试使用 `YURI_TEST_PRIVATE_AUTH=1`、`YURI_TEST_PRIVATE_PI=1`、`YURI_TEST_PRIVATE_OPENCODE=1`，可用 `YURI_TEST_OPENCODE_BIN` 指定测试用 OpenCode。测试不会复制用户的登录资料。通过这些检查不能证明真实云账号、其他平台、真实跨机器 SSH 或中继的业务结果。
