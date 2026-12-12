# Native BTW owner / main 装配合同

本模块包含 `chat-btw-model.ts`、`chat-btw-presentation.ts`、`chat-btw.tsx`、主应用 `application.tsx` 路由装配和 focused Vitest。单测与静态校验不替代真机 UIKit/Android 导航转场、键盘动画与真实 Host 验收。

## main 接口与 NavPage 路由合同

- 在实际 Chat scope 通过独立 `btwOperations = createPageOperations(btwRouteActive)` 创建 `createNativeBtwOwner({ runtime, sessionID, directory }, current)`。`btwRouteActive` 允许栈顶为所属 `chat` 路由或其推入的 `{ kind: 'btw', source: props.route }` 路由，确保推入 BTW 新页后 owner 与在途生成请求继续持有 authority，不因 `chat` 不在栈顶而立刻失活或退休；离开主会话/切到其他二级页/Host lease 替换/断连均会立刻失活并清理。
- BTW 使用独立原生二级页面 `NativeBtwPage`（`<NavPage testID="chat-btw-page" title={t('chat.btw.title')} headerBackTitle="" hidesBottomBarWhenPushed overlayContent>`），通过 `NavStack` 推入 `kind: 'btw'` 路由，对齐移动 WebView `MobileBtwPage`。页面不包裹 `NativeSheet`，也没有手写标题栏或右上角 `close` 按钮，统一由系统导航栏返回键与侧滑返回关闭；Android 通过 `androidNavigationHeaderTopInset()` 对齐顶部内容留白。
- `retainedChatRoute()` 在栈顶为 `btw` 路由时返回所属 `chat` 路由（与 `context-usage` 一致），保持主会话状态温存而不重建。
- 纯 router 将解析出的 `{ question: string }` 交给 `acceptBtwIntent(owner, intent, hasReferences)`。必须在主 send flight、selection flush、queue/history/draft admission 之前调用；queued-only/assistant/shell 的命令范围归 router。
- `plainTextRequired` 用既有十语言 `chat.btw.plainTextRequired` 提示，完整主草稿不动；无已有会话使用 `chat.btw.sessionRequired`。
- `accepted` 后，主 composer 只按捕获草稿 revision CAS 清空正文。附件、inline drafts、队列、引用及 selection ownership 不交给 BTW，也不能调用通用 clearDraft。`blocked` 不清正文。裸命令仅打开，无请求；带问题同步接纳并打开，一条请求未完成时新问题保留正文。
- owner `capture()` 返回 owner identity + revision；异步 UI continuation 将该 action 传给 ask/submit/retry/cancel/close/edit/removeQuote/open，拒绝旧 render/关闭重开动作。

## 路由同步、关闭归属与 reopen 规则

- `createBtwRoutePresentation`（`chat-btw-presentation.ts`）同步 `BtwOwner` 的 `open`/`presentationGeneration` 与 `NavStack` 的 `kind: 'btw'` 路由：
  - `open` 为 `true` 且栈中尚无该会话的 `btw` 路由（且源 `chat` 在栈顶）时，只推入一次 `kind: 'btw'` 路由，不重复 push。
  - 用户点击返回键或侧滑退出时，`NativeBtwPage` 的 `onDismiss`/`cleanup` 与 `createBtwRoutePresentation.sync` 只向捕获的 `owner.closePresentation(closeTicket)` 提交关闭，绝不按最新 owner 调用通用 close；本地取消在途请求并清空 side turns/draft/quotes。
  - 普通编辑、移除引用、完成响应、cancel/retry 不推进 `presentationGeneration`，所以当前页面在普通操作后仍可正常返回关闭，且不会触发重复 push 或替换。
  - 程序化 `owner.close()`、只读子 Agent 切换、Host/lease 替换、断连或主会话卸载时，如栈中仍残留所属 `btw` 路由则立即 pop/移除，绝不残留失效的空 BTW 页面。
  - 返回主会话后再次触发 `/btw`、`/btw <question>` 或选区「问一嘴」会推入新的干净 `btw` 路由。

## 回归测试与边界

- `chat-btw-surface.test.ts` 在 VM 中执行生产 `chat-btw.tsx` 与 `chat-btw-presentation.ts`，验证 `NativeBtwPage` 的 `NavPage` 属性（无 Sheet、无内联 close 按钮）、引用芯片主题高对比度竖线与提交、返回/卸载关闭归属、以及路由推入/返回清理/owner 替换/并发阻塞状态机。
- `chat-composer-commands.test.ts` 从生产 `application.tsx` 提取真实 `Chat` 声明验证 `/btw` 命令、推入 `kind: 'btw'` 路由、栈顶保持活跃、返回清理、以及 lease 替换自动退休并 pop 路由。
- VM 模拟不证明真实 UIKit/Android 导航转场、侧滑手势、Liquid Glass 材质、键盘避让与模型回答质量。

## 官方合同与刻意限制

已读安装的 `@opencode/protocol@2.2.1/dist/groups/session.js` session.generate：POST `/api/session/:sessionID/generate`，JSON `{ prompt }`，HTTP body `{ data: { text } }`。没有 location query、model/agent 字段。`@opencode/client` 的 `SessionGenerateOutput` 解开 data；Native 原始桥必须自行严格解开一次，不能接纳猜测的 flat envelope。

安装的 `@opencode/core` `src/session/generate.ts` 编译产物先 `context.select(session.id)`、`resolveModel(selection.session)`，用 selection.agent 与服务端历史构造 transcript，再执行一次 llm.generate。因此继承当前服务端 session 模型、Agent 与上下文；不下载主历史，不执行客户端工具循环。Web 当前发送前 applySendSelection 会额外写 session，本任务禁止该写入，Native 不复制。若未 flush 的 composer selection 与 session 不同，实际使用 session 已确认选择，不能声称选择完全相同。

Web 机制是完整响应非流式：12 条已完成 side turns 拼入 prompt、展示最多 50 条、loading 到最终 Markdown。cancel 结算当前 turn，可原位 retry；close 清历史/side draft。unknown、无 data、无 text、空 text、网络失败都为 failed，可重试。没有 session create/chat.send/session.command/PUT/history 写入或新后端。

NSH 只对 `POST /api/session/:sessionID/generate` 取消 JS 桥和原生传输的固定回复时限。Relay 建连、隧道失联和 Host 切换仍由原有连接及租约机制处理。

现有 `bindRequest`/Swift runtime.request 没有公开 AbortSignal/cancel。close/cancel/retire 只能 local abort：精确 request object 立即失权，迟到成功/失败不发布；**不能宣称取消远端模型费用或物理 HTTP**。同 owner 最多一条有发布权请求；取消后重试时原生旧 HTTP 可能仍运行。
