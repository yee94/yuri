# 终端与模型联选验收

在 Agent 菜单中选择执行终端，再从模型按钮选择该终端返回的模型。新建和已有会话共用这套选择。打开菜单不修改会话，选中终端会应用对应模型。切回 OpenCode 后核对原角色、模型、供应商和收藏。选择模型后核对会话回读、实际执行参数及回复。切换项目或远程 Host 后重新核对目录归属。

Alma 的 `herdr.AgentKinds` 和 `HERDR_AGENT_KINDS` 列出前九种终端，另四种来自设置中的 ACP 预设。自定义 ACP 由 Host 在启动时注册。

| 终端 | 模型来源 | 本轮验证及限制 |
| --- | --- | --- |
| Claude Code | 初始化结果及项目配置 | 真实指定模型、续聊、图片、审批与取消 |
| Codex | app-server 模型及项目目录 | 真实指定模型、续聊、图片、审批与取消 |
| pi | 原生提供商和模型 | 真实 CLI 配合隔离模型端点，验证续聊和写入审批 |
| omp | 原生提供商和模型 | 真实 CLI 配合隔离模型端点，验证续聊和写入审批 |
| Amp | CLI 公开的执行模式 | 实测模式发现和登录失败。未验证已登录生成 |
| OpenCode | 原有提供商、模型和角色 | 实测共享服务切出、回切及委派。原生服务中独立修改的历史不自动合并 |
| Devin | 账号模型目录 | 实测启动参数和登录失败。打印模式通过历史回放续聊，不接收图片 |
| Antigravity | `agy models` | 真实指定模型、续聊、图片、审批与取消 |
| Grok Build | `grok models` | 真实模型发现、生成、图片和续聊。文本与图片通过私有临时文件传递 |
| Gemini CLI | ACP | 实测缺少 API Key，未验证已登录生成 |
| Command Code | ACP | 实测要求登录，未验证已登录生成 |
| Cursor CLI | ACP | 实测要求认证，未验证已登录生成 |
| DeepSeek Harness | ACP | 实测返回原生模型 ID，未验证已登录生成 |

## 重复验证

从仓库根目录运行。目录检查不发送生成请求。真实对话测试会使用 Host 已登录账号并产生模型用量。

```sh
YURI_TEST_CATALOG_ONLY=1 bun run --cwd packages/gateway test:engines
bun run --cwd packages/gateway test -- engine-catalog.test.ts engine-executor.test.ts engine-routing.test.ts
```

用目录返回的实际模型 ID 设置下列环境变量。普通发送只运行所选终端，只有显式委派才创建子任务。

```sh
YURI_TEST_SHARED=1 YURI_TEST_DELEGATE=1 bun run --cwd packages/gateway test:engines \
  "opencode=$OPENCODE_MODEL" "claude-code=$CLAUDE_MODEL" "codex=$CODEX_MODEL" \
  "antigravity=$AGY_MODEL" "opencode=$OPENCODE_MODEL"
YURI_TEST_ENGINE_IMAGE=1 bun run --cwd packages/gateway test:engines codex antigravity claude-code
YURI_TEST_ENGINE_SVG=1 bun run --cwd packages/gateway test:engines claude-code codex antigravity
```

## 验收边界

- macOS、iOS 和 Android 在隔离 Host 目录快照下验证原生界面。Windows 覆盖平台交互和启动路径测试，仍需 Win32 实机验证。
- Linux ARM64 容器覆盖协议、路由、命令解析及前台 PTY 识别。终端身份识别单独覆盖 26 个名称，不能据此推断各终端都支持结构化聊天。
- Fleet 验证使用同一机器上的两个独立 Gateway。物理跨机 SSH 和中继仍需单独验收。
- 共享客户端的组件测试与网关联调不覆盖各发行宿主的完整交互。
