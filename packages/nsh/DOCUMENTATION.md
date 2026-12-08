# NSH native client

## Ownership

桌面 GitHub Star 提示由 `desktop-star-prompt.tsx` 挂载在连接本机 Host 的主窗口。每个设备配置累计五个来自当前可见会话的成功执行回执，按 Host 和事件 ID 去重。窗口空闲 15 秒后检查本机 GitHub CLI 的 Star 状态，有待确认请求、会话仍在运行或打开弹层时暂缓。已 Star、成功打开仓库或选择「不再提示」后，本地持久化关闭。`desktop.githubStar` 原生桥仅接受本地直连 Host 范围和固定仓库的操作，一键 Star 要求应用在前台。CLI 不可用时打开系统浏览器。新增原生桥随桌面安装器交付。

未经设计的运行时错误通过现有应用内通知显示。错误状态与恢复操作由原功能持有，临时错误反馈不占页面布局，不直接展示异常正文。

NSH 引擎的未处理错误由 iOS／Android 原生宿主接管，包括调用预算超限和 JS 堆耗尽。宿主暂停旧 Host 准入并只显示一个原生恢复界面。用户点重新载入后，旧宿主清理完成，再创建新的 NSH 运行时。重新载入沿用原存储，恢复已落盘的草稿和回执，通过正常启动重新读取 Host 状态。恢复按钮只启动新运行时，原点击或写请求不自动重放。

| 模块 | 职责 |
| --- | --- |
| `App.tsx` | 挂载原生应用 |
| `error-feedback.ts` / `error-notice.tsx` | 保留原 owner 的诊断与恢复状态。会话目标与朗读的读取、操作失败统一按移动 WebView 样式显示为安全区顶部居中的玻璃 Toast，3.5 秒后收起，浮层不改变页面布局 |
| `native-startup.tsx` / `newauthorization-cache-cleanup-root.tsx` | 正式入口先完成原生授权退休票据对应的历史缓存清理，再单向放行业务根；桌面宿主（`host.params.desktop === true` 或 `nsh/desktop` 可用的 macOS/Windows/Linux）挂载 `YuriDesktopApp`，移动端继续挂载 `YuriNativeApp`；后续失败保持页面并提供显式重试 |
| `desktop-application.tsx` / `desktop-state.ts` / `desktop-host-pool.ts` / `desktop-window-manager.ts` / `desktop-theme.ts` | PC 桌面端多主窗口与多活实例 Composition Root、窗口级隔离状态（`DesktopWindowStateProvider`）、引用计数多活连接池（`HostRuntimeProvider` / `desktopHostPool`，同 Host 多窗复用 SSE 与 SWR、跨 Host 并发互不干扰）、启动加载设备级聊天偏好（含 `persistChatDraft`）、Quit 冻结快照与失焦/关窗/退出统一刷盘活跃草稿、冷启动多窗口连接恢复（含自动重建 SSH 隧道）、Electron 主题/几何常量（`carbonfox-light` / `cursor-dark`）、原生应用菜单（含 `Mod+Shift+N` 新建窗口）与窗口作用域快捷键映射 |
| `desktop-ssh-core.ts` / `desktop-ssh-panel.tsx` | PC 桌面端 SSH 远端主机管理与直连隧道 UI（`~/.ssh/config` 导入、主机增删改、当前窗/新窗口连接、远端版本检查与自动升级进度/重试、脱敏日志；强制直连本地端口转发，严禁未配对走 relay） |
| `desktop-shortcut-registry.ts` / `desktop-shortcuts.tsx` / `desktop-abort-escape.ts` / `desktop-quit-shortcut.ts` / `desktop-quit-shortcut-hint.tsx` | PC 桌面端快捷键注册表（与 `packages/ui/src/lib/shortcuts.ts` 同构，含 `new_window` `Mod+Shift+N` 以及焦点会话排序 `move_session_up` / `move_session_down` `Mod+Shift+Up/Down`，支持 `/api/config/settings` `shortcutOverrides` 双向同步、上下文冲突检测、NSH `keymap` 转换）、共享胶囊键帽组件（`DesktopKbd`/`DesktopShortcutKbd`/`DesktopShortcutComboList`）、命令总线、`Ctrl+X` 前导键 HUD、长按主修饰键槽位提示、对齐 Electron 的双击 Esc 3000ms 中止确认与输入框防失焦（首按显示「再按一次 Esc 中止」`chat.statusRow.abortPrompt`，无弹层时消费 Esc 避免 `NSTextView.cancelOperation:` 导致失焦，且局部 Popover/Sheet 打开时通过 `bindDesktopEscapeBlocker` 自动退让），以及 macOS `modifiers.rs` 原生消费纯 `Cmd+Q` 驱动的 2000ms 双击退出确认与顶层居中玻璃提示浮层（`DesktopQuitShortcutHint` / `desktop.quitShortcutHint`，按其他键、切窗、失焦或超时取消，菜单栏/Dock 退出与无可见窗口直退） |
| `desktop-titlebar.tsx` / `desktop-sidebar.tsx` / `desktop-session-hover-core.ts` / `desktop-session-hover.tsx` / `desktop-sidebar-drag.ts` / `desktop-sidebar-focus.ts` / `session-order.ts` / `desktop-sidebar-remote.tsx` / `desktop-new-session.tsx` / `desktop-new-session-draft.ts` / `desktop-draft-target.ts` | 对齐 Electron 的顶栏左控、Windows 窗口控制、48px 会话顶栏（Session Switcher / Context Ring / Open-in-App / Services 弹层含 Magpie 单提供商与单账号手动刷新、窗口标签格式化及单项刷新失败提示 / Per-Window Host 切换与新窗口打开及 SSH 升级提示 / Terminal & Right Workbench 开关）、左侧项目与任务树（含 Hub 跨机器远程项目与远程任务分组 `DesktopSidebarRemoteSection` 及远端项目会话拖排、展开项目超出默认 5 条的「显示更多」折叠边界时保留进行中运行/待确认与当前查看会话以对齐 Electron `selectVisibleById`、跨桌面与移动多端共用 `projects-order-touch.ts` 的多作用域拖拽排序——鼠标 8pt 激活 / 触屏 350ms 长按、置顶、任务活动列表（`__tasks__`）与本地/远端项目会话均经 `/api/session-folders/order` 持久化及 `yuri:session-order-changed` 多端实时同步（桌面端、移动端 `ProjectsTaskList` / `SessionSwitcher` 与 Web 共享同一份 `__tasks__` 顺序与活动时间戳基线；`createRuntimeEvent` 经 `subscribeRuntimeEvents` 接入桌面多活池归一化的 `global:<connectionId>` 单条与批量 `runtime.events` 事件流）、手动模式下项目头拖拽经 `/api/config/settings` 持久化、聚焦自动定位与滚动对齐 Electron `scrollFocusedSessionRow`——`Cmd+E` 自动展开侧边栏并切换视图，视图切换及大搜/快捷键等导航定位会话或项目时单次展开折叠祖先项目并扩充可见条数、已完全在视口内时保持滚动位置、视口外或被裁切时平滑滚动至视口约 1/3 处并尊重 `reduceMotion()` 且不主动打开关闭的 Settled 抽屉、原生右键菜单、会话悬停详情卡（`DesktopSessionHoverCard` 对齐 Electron `SessionHoverDetails`，基于单活协调 `HoverCard` 保证同屏最多仅显示一张卡片不重叠、支持移入卡片选中复制，仅在悬停打开时懒挂载完整标题/相对时间/项目与多路径工作区/分支或 Detached HEAD/完整目录路径/Host 与按目录隔离的权威模型，不发起额外请求，点击/右键菜单/重命名/拖拽/快捷键提示时关闭）、双击会话打开 Mini Chat 浮动窗口、行内重命名、Settled 抽屉、`SidebarFooter`）与居中 New Session 欢迎页（`Cmd+N` 按 Electron `openNewSessionDraft` 规则继承当前会话项目与精确分支/worktree 目录、保留未注册目录不静默回退无关项目并在首条发送时补齐项目注册；新会话草稿经 `desktop-new-session-draft.ts` 按 Electron `deriveNewSessionDraftID` 分区并复用 `openDraft` 持久化文本与附件，切对话、切分支/worktree 与重启不丢失） |
| `desktop-chat.tsx` / `desktop-session-pool.ts` / `desktop-scroll-controller.ts` / `desktop-motion.tsx` / `desktop-workbench.tsx` / `desktop-terminal-dock.tsx` | 居中 800px 对话流（右对齐用户气泡 + 悬浮 Copy/Fork、齐左助理回复、折叠推理/工具行、24px 圆角桌面 Composer 含引用芯片、斜杠命令与 Agent/Model 弹窗；每窗口通过 `desktop-session-pool.ts` 保活最近 3 个活跃会话的原生子树，命中热池零重排零重建直接切 `display` 并重播 180ms 入场动效，后台会话自动暂停 SSE/4s 轮询/`sessionMetaQuery`/快捷键/布局回调并在切回时走 SWR 复用与 `chatOwners` 置顶；淘汰后由按窗口与连接隔离的 64 条 LRU 行锚点滚动快照无缝兜底；单一跟底控制器在 120Hz 触控板拖动/惯性期间零定时器分配、滚轮突发合并尾触发，拖动开始即释放原生 `follow_end`，跨帧累加向上位移且贴底重吸附阈值收紧至 8px）、右侧圆角内嵌工作台（多标签文档栏 + 原生 `<Editor />` 保存与 Markdown 预览 + 原生 `<DiffView />` + BTW「问一嘴」标签页 + Files 树 + Git/Changes）以及底部 PTY 终端 Dock（原生 `<Terminal />` + 多标签） |
| `desktop-illustrations.tsx` | PC 桌面端空状态、异常与加载插画复用层（复用 Electron `filePreviewUnavailableArtwork` / `tasksAllDoneArtwork` 与 `GuiPreviewLoading` 折角文档脉冲动画、`ChatEmptyState` `YuriMark` 水印及 `DictationTestDialog` 同心圆环 SVG），按 `desktopPalette()` 实时投影主题色并应用于任务列表空态、文件/图片/Diff/浏览器/GUI 插件失败态、GUI 插件文件预览加载态、空会话水印与语音测试弹窗 |
| `desktop-selection-core.ts` / `desktop-selection.tsx` / `desktop-btw-core.ts` / `desktop-btw.tsx` | PC 桌面端选区动作与「问一嘴」侧栏对话（对齐 WebView `TextSelectionMenu` 与 `BtwPanel`）：在 Session 正文/代码块、工作台 `<Editor />`、Markdown 预览及 `<DiffView />` 行选区附近弹出「添加到对话 (`⌘L`)」与「问一嘴 (`⇧⌘S`)」双选项胶囊（其中 `<DiffView />` 通过末选行下方的零高度 `DiffAnnotation` 锚点跟随选中行与滚动并在滚出视口时自动隐藏，点外部、`Esc`、失焦或切换选区时同步清除原生选区高亮并按需 blur 编辑器），支持窗口级单一活跃选区协调、快捷键优先拦截、按 session/draft 隔离的引用队列，以及复用 `chat-btw-model.ts` 的工作台 `btw` 标签页与 Tab 关闭/Host 切换自动退休清理 |
| `desktop-prompt-navigator-core.ts` / `desktop-prompt-navigator.tsx` | PC 桌面端会话左侧提示词导航条（对齐 Electron `PromptNavigatorRail`）：在常规会话正文区左侧垂直居中渲染加载更早按钮（`^`）与最多 30 格可滑动横线刻度（通过 `<List onViewableItemsChange>` 实时高亮视口内可见轮次含仅助理行可见，悬停呈现 Codex 风格近邻波浪缩放与带引用芯片/AI 回复摘要的悬浮预览卡片、滚轮步进、边缘自动轮播、窄视口自动收窄热区与旧历史 prepend 无跳动偏移补偿），点击直达对应轮次并支持 `Mod+Alt+P`（`toggle_prompt_navigator`）键盘导航与 `Esc` 关闭 |
| `desktop-views.tsx` / `desktop-schedules.tsx` / `desktop-usage.tsx` / `desktop-settings-window.tsx` / `desktop-command-palette.tsx` | 独占主视图（Assistants 悬浮双栏 + `AssistantWallpaper`、独立 `DesktopSchedulesView` 原生 macOS 26 液态玻璃双栏与悬浮 Inspector 详情/编辑器含历史分页与实时刷新、参考 NSH 移动端的苹果 macOS 26 液态玻璃风 `DesktopUsageView` 含悬浮玻璃分段胶囊与操作胶囊、光泽渐变度量卡与份额色带、渐变双栏排行榜、53 周蓝调热力图与单列全宽等高窗口网格套餐额度卡片及统一 Canvas 刻度+时间指针与 Magpie 单项手动刷新反馈）、扁平单行 44px 顶栏的居中分组可搜索设置弹窗（通过 `DesktopNavPageProvider.trailingAction` 以真实 flex 槽位+细竖分隔线承载关闭键、避免悬浮覆盖，复用 `SettingsPage` 与统一桌面按钮规范 `desktopButtonStyle` / `desktopIconButtonStyle`）、全局搜索与命令面板（`Mod+P`，按连接 key 重建作用域并设 `requireLifecycleActive: false`，并发查询 `/api/session?search=`、`/api/yuri/content-search` 全文及跨标题+正文多词检索、`/api/fs/find` 文件检索与跨机远程会话，集成 `settingsSearchItems` 子设置深跳与中英双语命令关键词，基于共享 `rankCommandPaletteResults` 实现跨分类多词标题分层与平滑时间衰减混排、空查询优先展示近期会话、支持 6 分类筛选、匹配高亮、2 行正文摘要与点击直达精确 `messageID`）、快捷键弹窗（`Mod+.`）、新增项目弹窗与本地 Host 发现 / 直连 / E2EE Relay 配对连接页 |
| `desktop-onboarding.tsx` / `desktop-setup-tour.tsx` / `desktop-tour-stage.tsx` | PC 桌面端启动页（`DesktopStartupSplash`）、液态玻璃 OpenCode 初始化与远端连接选择器（`DesktopOnboardingChooser` + OpenCode 就绪翡翠绿粒子庆祝）及**独立原生窗口**（`680×588` 紧凑黄金比例，禁用最大化）承载的 5-Act Liquid Glass 初始化引导（`DesktopSetupTour`：首次空工作区独占当前窗口呈现、手动重开通过 `<Window id="yuri-setup-tour" backdrop="window">` 弹出独立原生窗口而非 Dialog；所有前景卡片、悬浮顶栏步进胶囊、Emblem 透镜及次要按钮均采用 macOS 26 原生 `glassEffect: 'regular' | 'clear'` + `glassTintColor` + 无硬框 `borderCurve: 'continuous'`，叠加底层流体极光光场、142 点 Yuri B 轮廓粒子聚拢与描边、双 3D 轨道透镜、Magpie 星座图、Capabilities 光纤剧场、响应式 Connect Anywhere 双向加密拓扑与 Pairing v2 扫码、Ready 双侧礼花与起手式草稿预填；按 Host 分区持久化） |
| `desktop-voice.tsx` / `desktop/src/{voice,volcengine_voice,modifiers}.rs` | PC 桌面端 TTS 与 ASR 完整能力与 Electron WebView 交互对齐：复用移动端 `observeNativeVoiceSettings`（监听 `yuri:speech-settings-changed` SSE 与 `voiceSettings.changed` 原生事件实时刷新）、`createNativeSpeech` / `NativeSpeechAction`（消息操作栏 + 工作台 Markdown 预览朗读，带提供商 Tooltip 与恢复/重播菜单）、`createNativeSpeechFollow`；Rust 宿主对齐 iOS 能力——TTS 支持火山直连双向流式 WS（`/api/voice/session` + macOS `AudioQueue` 24kHz PCM16LE 实时流播 + 364 字幕与 80ms 播放进度上报 + 音高/音量）及 `say`/`browser`/`openai`/`openai-compatible`/`local` 路由；ASR 支持 `/api/voice/settings` 权威配置校验、火山直连 SAUC 二进制 WS、OpenAI 兼容 WAV 上传（`/api/stt/transcribe`）与 Host `/api/dictation/ws` 流式回退（保留 PCM 支持重试）；交互层完整对齐 Electron `DesktopDictationButton` / `DictationLoading` / `yuri-dictation-caret`（遵循 `dictationEnabled` 显隐、`modifiers.rs` 窗口级 `desktop.pointer` 捕获输入框 500ms 长按说话且拖出输入框仍持续跟踪并在窗口任意处释放确认、全屏 `<Overlay cursor="none">` 隐藏系统指针并渲染 B2 三点环绕加载/绿色三竖条跟随光标、麦克风 B2 加载动效无多余文字、输入框隐藏原生光标并叠加 2px 绿色光标与 1600ms 文本更新拖尾光晕、录音 1px 绿框与邻控 40% 降噪、Enter 确认 / Esc 取消 / 失焦自动完成、开始录音前自动停止朗读） |
| `desktop/`（`Cargo.toml`、`local-server.mjs`、`src/{main,local_server,bridge,store,ssh,relay,stream,voice,volcengine_voice,os}.rs`） | 跨平台 NSH 0.8.0 Rust 桌面宿主（macOS `nsh-platform-macos` AppKit / Windows `nsh-platform-windows` Win32）；启动时自动通过 `local_server.rs`（优先 Bun、兜底 Node.js ≥ 22.13）拉起重构后的 Yuri Backend Gateway（Effect v4 + Bun + Rust FFI + Built-in OpenCode 2，`dist-gateway/index.mjs`，dev 模式设置 `YURI_DEV=1` 与独立数据目录彻底隔离正式 Relay）；实现多活连接租约池与原子持久化（按连接粒度隔离事件流/终端/Relay 隧道）、SSH 直连隧道管理（`~/.ssh/config` 导入、防选项注入、强制禁止未配对走 relay、连接后非阻塞远端版本检查与便携版/容器/npm 自动升级）、P-256/HKDF/AES-GCM E2EE Relay v1、SSE 事件流、认证 PTY WebSocket、TTS/ASR 语音桥接与设置写回失效、草稿存储、外观字体投影、本地 Host 发现及系统文件/外链打开能力 |
| `application.tsx` | Composition Root：四 Tab 根布局（`Home`/`ConnectedHomeTabs`/`ProjectsHomeSurface`）、全局生命周期、路由注册表与 `NativeRetentionRoot` |
| `app-navigation.ts` | Layer 0 导航与跨页桥接：`Route`/`TourOwner` 类型、`nav` 栈、语义导航命令（`openChat`/`openResourceFile`/`openBotEditor`/`openTaskEditor`）及共享单例（`mountedChats`/`resourceConnectionClear`/`voiceSettingsBridge`/`projectChangesSource`） |
| `workspace-surfaces.tsx` / `setup-tour-surface.tsx` / `connection-surface.tsx` | 独立业务路由页与状态机：文件/BTW/连接编辑器/设置操作壳、Setup Tour 单例与路由壳、Welcome/QR/Direct 连接状态机与 `ReauthorizeConnection`/`AddConnectionPage` |
| `chat-page.tsx` | 薄 Chat 装配视图：按严格 DAG 顺序组合 `chat-mode` 与 5 个深控制器渲染会话与助理对话 |
| `chat-mode.ts` | Chat 策略适配器（Strategy/Adapter）：封装 `session` / `assistant` / `remote` 布局、顶栏与平台差异 |
| `chat-overlay-coordinator.ts` | Chat 浮层中介者（Mediator）：统一管理会话信息、模型、Timeline、Goal、MCP、Changes、资源/图片预览、搜索、输入框展开、语音与 BTW 等浮层及互斥门控 |
| `chat-selection-controller.ts` | Chat 正文选区状态机（State Machine）：协调原生 TextView 选区、按压竞态窗口与引用/复制 |
| `chat-scroll-controller.ts` | Chat 单写者滚动控制器：统一 `List` ref、Chrome dock、历史分页、阅读锚点、`followBottom` 与键盘/输入框增长跟底 |
| `chat-dispatch-controller.ts` / `chat-voice-controller.ts` | Chat 业务门面（Facade）：前者负责乐观发送、飞行动画、首发 admission、队列、斜杠命令与引用键盘；后者负责语音播报、自动朗读、听写、按住说话与附件选取 |
| `mobile-init-model.ts` / `mobile-welcome.tsx` | 冷启动超时使用移动 WebView 的网络恢复提示。已进入应用的连接在后台恢复，只有授权失效时回到连接页 |
| `features.tsx` | Bot 与计划任务编辑、模型目录、校验与提交反馈 |
| `projects*.ts*` | 项目/工作树与会话目录、目录注册/克隆、全局搜索及独立失败恢复 |
| `projects-remote-catalog.ts` / `projects-remote-list.tsx` | 读取 Hub 项目目录、目标 Host 摘要和分页，投影所属会话、任务与文件夹，并承接远程项目操作 |
| `projects-worktree-form.ts` | 单个打开表单的独立草稿、Host 隔离的成功源分支偏好、默认值/名称碰撞与有界字段预校验；创建仍归 Projects controller |
| `projects-worktree-picker.tsx` / `projects-worktree-branches.ts` | 源/现有分支共用 picker，适配 Web 模糊相关度与匹配/其他分组，呈现读取状态与显式重读；不持有网络或草稿 |
| `projects-home-sheet.tsx` / `projects-presentation.ts` | 项目首页选项的系统 Sheet 生命周期、复用编辑/目录/工作树 owner，以及 Web 手机项目卡片、工作树表单的有限几何映射 |
| `gui-apps.ts` / `gui-apps-sheet.tsx` / `gui-apps-native.ts` | iOS 与 Android 的 Projects 应用入口读取已启用 GUI 插件数，打开 `NativeSheet` 后加载实际注册页面。插件数与注册页面目录对齐 Web GUI host，各自按 Host lease 只确认一次：离开首页、切 Tab 或回到前台不重跑离屏探测，重开面板直接显示已确认目录；目录另按语言区分，失败不缓存。卡片选择等目录关闭后交给 GUI owner 呈现，原 owner 退休完成后才能再开。Android 的插件页面与匹配到插件的文件预览也用 `NativeSheet` 承载。隐藏、后台与 Host 失效取消旧请求并退休其页面。 |
| `projects-task-card.tsx` / `projects-task-presentation.tsx` | 原生任务行、侧滑与空态，以及首页任务、项目和会话共用的更多菜单呈现；操作和归属仍由 Projects controller 管理 |
| `session-list-motion.tsx` | NSH 跨端（PC 桌面侧边栏 `<List>`、Settled 抽屉、移动端 `ProjectsSessionGroup`/`ProjectsTaskList`/会话切换器及远程项目/任务列表）共用的高性能原生会话列表动效引擎：`createSessionListMotion` + `SessionListAnimatedRow`。通过被动 `onLayout` 高度表计算像素级精确的前缀累积 FLIP 位移（零 `measure()`、零重排）；在虚拟 `<List>` 中采用单阶段原子提交——移出项即时离场、所有留存行在同一个 `batch()` 内同步写入原生 `AnimatedValue.setOffset` 并启动临界阻尼弹簧（`stiffness: 420, damping: 38`），彻底消除两阶段停顿、替换行顶补撑大回弹与 1 帧闪烁，且原生动画通道独立挂在引用永不重建的内层 `<View>` 上避免晚一帧 rebind；在 `<Each>` 卡片列表中通过单次节点级 `ViewRef.animateLayout` 同步收拢行高与外层圆角卡片且不叠加冲突位移；支持连续快速归档速度衔接、同序刷新不打断动画、撤销恢复平滑回归。`collapse` 模式（桌面会话 `<List>`）在移除不超过 3 个且均已挂载的会话行时原地收高淡出，其余变化按 `compositor` 提交。虚拟列表只动画已挂载行（单次最多 64 行滑移、36 行进入，列表上限 2000），项目折叠/展开、Show More 与长文件树照常有动效；`layout` 模式退出上限 3、进入上限 16。首次填充、整表替换、会话拖拽落位与 `reduceMotion` 静默提交 |
| `desktop-session-mutations.ts` | 桌面归档/删除与撤销的唯一 owner（侧边栏、右键菜单、归档快捷键共用）。归档乐观移出并级联子会话，成功后给 5 秒撤销与「查看归档」；删除确认后先隐藏，窗口到期才发 `DELETE`。Toast 单槽，同一窗口期内的连续操作合并为一个批次（删除计时随之顺延）。批次捕获窗口、Host runtime 与 lease：lease 失效后不写旧 Host。任务视图的 settle 与 Electron 一致，不出撤销 Toast。桌面文件树与侧边栏项目折叠复用 `session-list-motion.tsx` / `projects-collapsible.tsx` |
| `session-switcher.tsx` | 聊天左滑打开全局 `NativeSheet`，与 `mod+b`、命令入口和首页共用任务列表。顶栏提供原生新增按钮 |
| `projects-icon.tsx` | 文件树和任务卡共用项目图片、按原生授权与图标版本隔离的有界内存缓存、读取合并和内置图标回退 |
| `projects-summary.ts` | 复用共享 session ownership 的项目头会话总数、最大更新时间与目录分页 partial 标记；不拥有数据读取 |
| `session-catalog.ts` | 根 session-index 的逐目录展示采用、失败/待处理保留和完整性判定；不拥有 transport 或通知授权 |
| `assistants*.ts*` | Bot 联系人、真实设置集合、详情、渠道配置与清空历史确认 |
| `assistants-workspace.tsx` / `assistants-bubble.tsx` / `assistants-presentation.ts` | Bot 目录/对话的静态线稿壁纸、主题面板、头像名称入口、联系人正文和卡片共用的气泡轮廓及正文时间；不拥有传输、排序或滚动 |
| `schedules*.ts*` | 计划目录、详情、opaque 游标历史、按项目隔离的写入与部分失败恢复 |
| `settings*.ts*` | 设置目录及各自拥有的表单/集合；导航由 application 装配 |
| `settings-basics.tsx` 已保存连接 | 列表沿用移动 WebView 的实例图标和连接状态，地址在编辑页查看。新增区直接提供扫码和连接链接，沿用 Welcome 的扫码和链接浮层。原生选择提交后返回，失败且选择未变时在目标行提示。 |
| `settings-controls.tsx` / `native-density.ts` | [原生设置页面、分组、行与控件合同](./SETTINGS-DESIGN.md)；迁移保留原搜索锚点、业务作用域及保存 owner |
| `local-compatibility-preferences*.ts` | transport-scoped 品牌文本与设备级 Capacitor iOS 兼容 flag 的本地串行 owner/Storage adapter；Prefs 已实际消费，品牌仅接受原生持久 transportID，无 root、Host PUT 或原生 UI 副作用，合同见 `tests/local-compatibility-preferences/README.md` |
| `settings-preferences-fields.tsx` / `settings-preferences-preview-visibility.ts` | Chat 三类偏好的纯展示与 Scroll-content 实测交集；唯一预览 clock 只在当前页面、真实可见且系统允许动态效果时运行，不拥有读写、receipt 或导航；合同见 `tests/settings-preferences-fields-contract.md` |
| `settings-sessions*.ts*` / `settings-preferences-device*.ts` / `settings-voice-catalog*.ts*` | Sessions 的 CLI/browser/passkey 独立区块、设备内 Chat 偏好和真实 say/原生声音目录；root、Chat 与 Swift 已接线，系统认证与设备验收边界见 `tests/settings-sessions-preferences-voice-contract.md` |
| `settings-github*.ts*` / `settings-git-credentials*.ts*` | GitHub 多账户、Host 设备授权/取消、exact OAuth 删除与 discovered 身份 metadata 导入；状态机及验证边界见 `tests/settings-github/README.md` |
| `settings-about*.ts*` / `ios/DiagnosticsBridge.swift` | 三版本、Host 更新确认/执行/进度/恢复、默认关闭的有界安全 runtime 事件日志与分享 |
| `settings-client-update.tsx` / `settings-about-update-view.tsx` / `scripts/build-ota-sdk.mjs` | 客户端签名更新、设备 Beta 偏好，以及客户端和 Host 共用的原生更新半浮层。iOS／Android 共用 NSH 0.8.0 的验签、冷启动试运行和回退，兼容性按原生壳代际隔离。配置与分发见 [README](README.md#生产-ota) |
| `connection-editor*.ts*` / `ios/connection-editor.swift` | 已保存连接提供一个编辑入口，同页显示名称和地址，使用导航栏保存和脏稿离页保护。改名仅写元数据，替换地址沿用原生重新授权和版本检查 |
| `blocking.tsx` | 原生权限确认、条件表单、输入校验和答案提交 |
| `Icon.tsx` | 将现有 Yuri 图标路径绘制为 NSH 原生 SVG 图片 |
| `glass-surface.ts` / `native-tab-bar.tsx` | Android 浮动控件、Tab 和展开的选择面板使用主题纯色与细描边。四 Tab 使用悬浮胶囊与共享 SVG 图标，iOS 使用系统 TabBar。内容末尾按实测 bar 高度留白 |
| `state.ts` | 按 Host 与页面生命周期隔离的服务端快照、聊天同步、发送与重试 |
| `notification-root-core.ts` / `notification-global-admission.ts` | 保留 APNs 原控制器的设置、live admission 与 launch 恢复；失败分别按 settings、live eventID、launch receipt 所有，成功只清自身失败。后台配置和投递失败留在控制器状态内，通知设置中的主动操作使用 Toast |
| `model.ts` | OpenCode projection / contact / inbox / event 的纯数据适配 |
| `runtime.ts` | NSH 到 Swift Host 的窄请求边界 |
| `drafts.ts` / `draft-storage.ts` | Host/草稿范围的文本、附件、引用与未知发送快照持久化及恢复 CAS（含 `flushAllDrafts` 供桌面退出/关窗/失焦立即刷盘）。安装原生草稿桥的 iOS、Android 与 Desktop（`DraftFileStore` + `StagedAttachmentStore`）将草稿、本地暂存附件索引和首次发送回执写入应用私有文件，使用原子替换。读取旧 NSH Storage 记录时先确认文件写入，再移除旧记录。草稿存储失败通过现有通知反馈。 |
| `attachments.ts` / `attachment-pick.ts` / `ios/AttachmentReceiptJournal.swift` | session URI 与携带 generation 的 contact descriptor 隔离、state 原 revision/page/generation adopter、lost ACK 原操作 GET 核对、原 scope 精确退役与重启 metadata write-ahead；复用 NSH 设备存储目录与 Keychain 原授权引用，草稿预览不转换为文件系统路径，详见 `ios/README.md#attachments` |
| `new-session*.ts*` | 未发送的新会话页面、本地选择与恢复、首次创建 receipt、Chat admission 及导航所有权转移 |
| `session-composer.tsx` | 普通会话与新会话共用的玻璃输入区、编辑器、原生输入装饰和操作栏。页面传入各自的草稿、语音和发送操作 |
| `composer*.ts*` | 原生命令、magic 模板、五域引用搜索、范围重定位与发送编译 |
| `composer-references.ts#normalizeNativeReferenceDeletion` / `composer-reference-keyboard-native.ts#beforeChange` | 实际 Input 删除触及已登记引用时扩展为整块删除，既有草稿 owner 同步清 sidecar；控制光标回到删除起点，IME composing 旁路，不改变程序化文本编辑的既有语义 |
| `native-composer-inline-chips.tsx` / `ios/ComposerInlineChips.swift` / `android/ComposerInlineChipBridge.java` / `desktop/src/composer_inline_chips.rs` | 原 Input 的引用与附件 citation 图标和标签色（覆盖移动与桌面 Chat、新会话和计划任务提示词输入框）；iOS 与 macOS 桌面端使用 TextKit 定位非交互 overlay，不改变逻辑字符和选区，合同与真实 UIKit 证据见 `tests/composer-inline-chips-uikit/README.md` |
| `composer-attachments.ts` / `drafts.ts` | 普通会话和新会话选取附件后从原选区插入引用，引用与本机预览在同一草稿操作里更新。移除任一侧同步另一侧。提交时上传本机附件，投递展开图片的 Host 路径，队列编辑恢复短文件名。 |
| `composer-restoration.ts` | Edit、Revert、队列编辑从已发送内容重建草稿引用与附件，语义只取自持久证据（会话卡片、`[skill:]`、agent/file 附件），普通 `@` 文本保持原样。用户消息的复制与导出由 `transcript-body-model.ts#nativeUserCopyText` 去掉会话卡片。 |
| `composer-command-router.ts` / `chat-composer-commands.ts` | Chat/新会话共用的本地命令 identity、上下文准入、候选与提交分流和正文 CAS；Chat 只装配既有历史、compact、导航、模型、BTW 与 Timeline owner，不拥有传输或主发送 flight |
| `composer-send.tsx` | 手机端单一发送/停止触区、语义反色圆盘与提交中反馈 |
| `voice-activity-icon.tsx` | 会话听写与朗读共用的原生图标，沿用 WebView 的固定语音绿、双层呼吸光晕和减少动态效果设置 |
| `chat-composer-selection.tsx` / `chat-models*.ts*` | 独立 Agent/模型按钮、原生 Sheet、最近/收藏、variant 与权威选择 |
| `model-picker-presentation.tsx` / `provider-logo.tsx` / `model-variant-memory.ts` | Chat/新会话共用的 variant 选项与二级页、非 iOS 高度手势 fallback、Provider 原始 artwork、设备内按 Host/目录/会话/Agent/model 隔离的 variant 偏好 |
| `native-sheet.tsx` / `sheet-presentation.ts` / `ios/SheetPresentation.swift` | iOS 系统 pageSheet、detents、关闭保护与真实 completion；非 iOS 使用 NSH Sheet |
| `native-select.tsx` / `select-keyboard.ts` / `native-date-picker.tsx` / `ios/DatePicker.swift` | 系统 Sheet 承载的搜索选择器、键盘导航与系统单日期控件。`NativeSelect` 选中即收起，取消交给 Sheet 的下滑或返回交互 |
| `native-switch.tsx` / `ios/NativeSwitch.swift` / `android/NativeSwitch.java` | iOS 和 Android 宿主注册系统开关，TSX 持有权威 checked 值，未接受的翻转恢复原值。没有注册该组件的宿主使用 `nsh/base` 的开关。 |
| `chat-chrome*.ts*` / `ios/ChatHeaderCollapse.swift` | 会话顶栏与底部附属区跟随阅读位置，预览与完整输入框由编辑器焦点控制 |
| `chat-header*.ts*` / `chat-session-info.tsx` / `ios/ChatHeaderEdge.swift` | 会话顶栏的玻璃标题、返回和工作区菜单。标题胶囊内右端用圆环显示上下文进度，用量未知时只画中性圆环。点击胶囊打开同一个系统半浮层，上方展示项目和工作状态，下方展示上下文用量。子会话和工作树在 Sheet 可交互后通过当前会话 Host 读取。子 Agent 导航等待 Sheet 关闭完成，并保留原 Host 与项目归属。 |
| `chat-mcp*.ts*` | 会话 workspace 的 MCP 状态系统 Sheet、双域读取、连接核验与关闭后新增导航；不是 MCP 设置页的替代实现 |
| `chat-timeline*.ts*` | 独立 Timeline 系统 Sheet、全文 user 消息搜索、原焦点/分页/历史操作的窄回调装配、pending 与关闭代际；Chat 已装配，UI 回调捕获 presentation/operation 票据，合同见 `tests/chat-timeline-contract.md` |
| `context-usage*.ts*` | 独立完整上下文 overview、生产只读 route/commit observer 消费、retained-wire adapter、增量统计和原始 JSON；不替代 header metadata |
| `chat-queue.tsx` / `chat-changes.tsx` | 队列操作/恢复与延迟构造的 workspace 变更列表；队列编辑重试先由 state 核对原 DELETE 结果，合同及 headless/UIKit 证据边界见 `tests/queue-goal-recovery-contract.md` |
| `chat-changes-owner.ts` | Changes page-operation 对应的 reader 生命周期、首次读取与历史目标选择；只保留展示快照，不沿用退役读写 authority |
| `chat-goal*.ts*` / `chat-tasks*.ts*` | Goal 原生命令/状态呈现、任务窄投影与 Tasks/Changes 的唯一浮层 owner；实时生命周期仍归 state |
| `desktop-composer-status*.ts*` | PC 输入框上方的 Changes／Tasks 状态栏与浮层；复用 workspace Changes owner、任务投影和同一浮层 owner |
| `transcript-actions*.ts*` / `transcript-tools*.ts*` / `transcript-shell-*.ts*` / `shell-output-inspector.tsx` | 消息操作、历史恢复、session 级 slash undo/redo/fork 与 compact admission/receipt、工具详情、用户 `!` Shell 全宽原生终端结果卡片（内联预览/错误高亮/实时耗时/退出码徽章，点击直接联动共享 `NativeShellOutputInspector` `NativeSheet` 检视面板）及历史模型身份/耗时投影；窄回调与装配边界见 `tests/transcript-session-actions-contract.md` |
| `fork-progress.tsx` | fork 期间的整页三步进度。源会话显示准备、复制、打开三步，失败或离开页面时清除；不显示历史加载步骤 |
| `project-directory-sheet.tsx` | 新建聊天页项目面板里的“新建项目”：现有 `ProjectDirectoryPage` 装进单个系统 Sheet，关闭完成后才把新项目交给调用方切换草稿 |
| `transcript-body*.ts*` / `transcript-time.tsx` | 原始 content 顺序、Activity/工具组折叠及共享消息时间格式 |
| `message-text.tsx` / `message-references.ts` | 原生 Markdown 的 inline skill/command/file/session/citation 展示；复用 Web reference detector，不改原文和发送语义 |
| `message-mermaid.tsx` | Markdown 围栏的原生图块、主题色转换、源码复制和全屏预览，复用 Web 的 Pele 布局 |
| `attachment-card.tsx` / `attachment-presentation.ts` | Chat/新会话附件缩略图、消息文件与 Markdown 图片接线；固定消息 frame、串行资源读取、exact scope/source 生命周期与失败重试，不拥有上传 receipt |
| `native-image-preview.tsx` / `native-image-preview-model.ts` / `native-media-gallery*.ts*` | 桌面与移动端共用的全屏液态玻璃媒体画廊（图片 + 视频）：支持同一 Session 跨消息按时间线合并（含虚拟化离屏消息懒加载）、左右滑动/触控板横滚/滚轮/方向键与底部胶片缩略图切换、缩放控制胶囊（`−`/`100%`/`+`）、双指/触控板捏合缩放与视频播放控制；Android 自动回退无模糊实底材质 |
| `resource-raster.tsx` / `resource-raster-presentation.tsx` / `ios/ResourceRasterImage*.swift` / `android/ResourceRasterImageComponent.java` | opaque 原件 lease 的原生图片解码、像素预算、尺寸事件与退役；展示层提供本地 decode 重试，同一个 ResourceBridge 拥有原件和读取授权 |
| `native-image-preview*.ts*` | iOS/Android 共用固定尺寸缩略图与全屏预览。一个原生触摸面复用 WebView 的双指缩放、按点双击、平移、越界下拉及切图计算。按消息登记图集及来源矩形，保留 lease、来源换代和页面退役约束。见 `NATIVE-IMAGE-PREVIEW-VALIDATION.md` |
| `transcript-materialization.ts` | Chat 所有的精简 Activity 双并发 exact-fill、失败状态与显式重试；虚拟行不拥有请求队列 |
| `speech*.ts*` / `ios/SpeechPlaybackBridge.swift` | Chat 单一朗读生命周期、消息操作、Host provider 路由及原生播放 |
| `native-auto-read*.ts*` | 设备偏好、权威正文完成 admission 与同一个 Chat 音频 owner 的自动串行朗读 |
| `history-*.ts` | 分页数据合并、唯一行投影、手势请求预算及显式消息定位；不补偿滚动 offset |
| `catalog-cache.ts` / `new-session-selection.ts` | 有界 runtime/目录目录快照、同域 single-flight、每次打开强制刷新及独立就绪发布；Chat 与新会话共用 |
| `history-cache.ts` | 原生 Storage 的历史展示 seed（完整展示窗口，含 provisional 标记与 settled 轮次 Changes 结果）、内存/持久化 LRU、写入/垃圾 journal 和 exact 授权物理擦除；不拥有消息、stream 或实时状态 authority |
| `sheet-search.tsx` | Sheet 搜索输入的统一留白与字号；编辑、选区、IME、ref 和键盘仍由真实 NSH Input 所有 |
| `native-input-metadata.tsx` / `ios/NativeInputMetadataBinding.swift` / `ios/NativeInputMetadataOwner.swift` | Chat/新会话多行输入、欢迎页单行连接链接的原 UIKit 编辑器 AX metadata；严格两级 wrapper、唯一直接容器/编辑器、逐字段让权及回滚，不拥有 spellcheck/编辑/布局；安装清单与 UIKit 未验边界见 `tests/native-input-metadata/README.md` |
| `native-composer-spellcheck.tsx` / `ios/NativeComposerSpellcheckLease.swift` / `ios/NativeComposerSpellcheck.swift` | 独立固定 `.yes` composer trait lease，生命周期归原 editor 对象；离窗/active/Host 不恢复，IME pending 退役交给 editor-associated 弱恢复票据；不改 AX owner 或 autocorrect，合同与效果未验边界见 `tests/native-composer-spellcheck/README.md` |
| `remote-desktop*.ts*` / `ios/RemoteDesktopBridge.swift` | 全屏原生桌面、手势/输入、JPEG 解码后 ACK 与恢复；认证传输仍归 RuntimeBridge |
| `appearance*.ts*` / `native-font-projection.ts` / `ios/AppearanceBridge.swift` / `ios/NativeFont*.swift` | 单根 Host 外观同步、固定 Web 字体的版本/SHA 下载注册、字体独立投影与原生 token 应用；合同及 UIKit 边界见 `tests/native-fonts/README.md` |
| `native-density.ts` | 同一 canonical appearance 的 padding 校验与显式 spacing 几何；当前实际消费者、固定 px/环境边界与 UIKit 未验项见 `tests/appearance-density-contract.md` |

NSH 将 Tailwind 间距单位设为 4.24pt/dp。显式布局和 Projects 首页在 Android 使用 `sqrt(padding / 100)`，iOS 再乘 1.06。设置卡片间距、行内纵向留白、共用图标和应用自绘控件使用较大的移动基线。安全区和实测 inset 由各页面继续消费。iOS 宿主从启动设定 1.06 倍字号与行高，Android 使用 `Configuration.fontScale × 1.02` 并响应系统配置变化。两端切换 Host 时保持各自的宿主倍率，Host 字号百分比仍由语义字号消费。
| `transcript-body*.ts*` | 原始 content 顺序、真实 head/tail 的 assistant 行投影、Activity 与内部 process 工具两层折叠 |
| `ios/ConnectionStore.swift` / `ios/connection-editor.swift` | 原子 Keychain 连接存储、原授权退休与精确 transport tuple -> opaque UUID 映射；旧记录原子补齐后才公开 transportID，损坏/写失败不发布临时身份 |
| `ios/RuntimeBridge.swift` | 同源请求、配对、凭据、事件流与连接生命周期 |
| `ios/SessionMessageStream.swift` / `ios/SessionMessageStreamDirect.swift` | Chat 唯一事件流的 WS/SSE attempts、真实 wire/游标/ready barrier，以及专用 URLSession WS；捕获、凭据、共享 Relay 和 registry 仍归 RuntimeBridge |
| `ios/AuthorizationCacheCleanup.swift` / `ios/AuthorizationCacheCleanupBridge.swift` | 从原生 durable pending 签发 root owner/ticket，核验 history 清理完成；最终退休 ACK 仍由 RuntimeBridge 组合所有 owner 后提交 |
| `ios/RelayTunnel.swift` | P-256 / HKDF / AES-GCM 与 Relay HTTP/SSE/WebSocket 多路复用 |
| `ios/GuiNetworkWire.swift` / `ios/GuiNetworkGateway.swift` / `ios/GuiNetworkLease.swift` | GUI 预览专用的回环 SOCKS5、gui-network v1 流控及 exact Host/owner 租约。首次非直连流才打开 Runtime 持有的认证连接；最后一份租约释放关闭监听。原生预览在 iOS 17 及以上为独立 WK data store 装配代理，并以实际安装状态回复 `network.ready`。生产入口装配与设备验收见 [GUI WebView 对齐计划](./GUI-WEBVIEW-PARITY-PLAN.md#w1-ios-网关) |
| `ios/GuiPluginPreviewBridge.swift` / `android/.../GuiPluginPreviewBridge.java` | 单一预览 ticket 管理文件、离屏 Apps 目录和已挂载的 Apps 页面。长驻模态呈递（文件预览、`kind: 'page'`、`resources.web.present`）通过 `host.call(..., { timeout: 0 })` 禁用 30 秒默认超时，目录探测与 `close` 保持有界超时。iOS 通过顶层 `presenter(from:)` 支持从已弹出的 `SessionResourceSheet` 之上呈递，等待转场时对 UIKit transition coordinator 回调做单次 resume 保护；双端均在原生层持久化插件 bundle 代码缓存（按 Host/pluginID 仅存 `token` 与 `code`，永不落盘 `options`，透明收发 `X-Yuri-Gui-Revision` / `X-Yuri-Gui-Code: cached`）、30 秒 TTL 的 0-GUI 插件快速短路提示缓存、稳定 Host-lease 文档源与 `/assets/*` immutable 缓存头；iOS 复用 Host-lease 级非持久 `WKWebsiteDataStore` 与已编译 `WKContentRuleList`，关闭等待 UIKit 完成并释放对应网络租约（重试前回收失效端口租约）。 |
| `ios/main.swift` | UIKit 生命周期及 NshAppView 装配 |
| `features-schedule-date.ts` / `ios/ScheduleDateBridge.swift` | Foundation 的 IANA 转换数据与验证；cron-parser 仍拥有 cron 解析和迭代 |
| `resource-web-preview*.ts` / `ios/ResourceWebPreviewBridge.swift` / `android/.../ResourceWebPreviewView.java` | 独立资源 HTML 内容预览；不承载 NSH 主界面，不注入主应用桥。iOS 17+ 通过 `ResourceWebPreviewNetworkLease` 复用 `GuiNetworkLease` 回环 SOCKS5 网关与 `proxiedPolicy` 代理外部资源，复用已编译规则与 Host-lease 级非持久 `WKWebsiteDataStore`，并支持在已弹出 Sheet 之上呈递；Android 在预览所有者的受限 URL 上交付主文档，允许非主 frame 外部 HTTPS 资源、开放对应 CSP 并启用 WebView 默认缓存（不依赖额外 AndroidX 依赖）。 |
| `android/.../ResourceLoopbackPreview.java` | 远程 HTTP localhost 预览使用独立的 IPv4 回环监听与每次预览生成的 `.localhost` origin。原生 `RuntimeBridge` 核验目标 instance/scope，使用直连或独立 E2EE Relay 的目标 GUI-network v1 通道，只访问所选目标的回环地址与端口。现有资源呈现 owner 退休时关闭监听、连接与 WebView，详见 [Android Host](./android/README.md#远程-localhost-预览)。 |
| `resource-html-*.ts*` / `ios/ResourceWebPreviewView.swift` / `ios/ResourceHTMLComponents.swift` | 文件 HTML 默认内联预览、源码切换、原生全屏 Dialog 与精确系统操作 presenter；每代稳定构造内容/NavPage/NavStack，exact anchor 的 UIKit dismiss completion 才放行同代 closed。ResourcePreviewOwner 唯一持有 read/stat/lease，专用 renderer 不误用通用 presenter 的 unsupported；装配合同与实际 WK 未验边界见 `tests/resource-html-viewer-contract.md` |
| `resource-navigation.tsx` / `resource-retirement.ts` | Files/直接资源预览的原生 Back 先等待 captured owner retirement，再 pop；禁用先 pop 的边缘手势。会话直接预览通过 `SessionResourceSheet` 复用同一资源 owner，按关闭按钮先退休再 dismiss，链接接力等待系统关闭完成。scope boundary 撤销读取后保留旧展示根等待退休，失败可重试；body 在 page/Each owner 构造期只创建一次 |
| `ResourcePresentationAnchor`（`ios/ResourceHTMLComponents.swift`） | 本代确切 controller 的 opening/dismiss 能力独立于 Host 动作授权；registerPresenter 严格校验 captured receipt，失败不重授。关闭失败按 owner/generation/attempt 拒绝退休，可在同 controller 重试；只有真实 UIKit dismiss completion 发 closed |
| `application.tsx` connection clear / `createResourceConnectionClear` | 仅连接 ID 变化的全局清理登记上述两类资源页的退休 gate；同步撤销旧 owner 读取，等 exact retirement 与全屏同代 onClose 后按捕获 route identity 删除。generation 丢弃旧完成回调，失败复用原页重试，后续新增 routes 不被旧清理删除 |
| `resources*.ts*` / `resource-svg.tsx` / `ios/ResourceBridge.swift` / `ios/ResourceSVGImageComponent.swift` | 只读文件/opaque 联系人附件与原件 lease；文件独有的串行 stat watcher、独立 WK SVG 图片模式及未验边界见 `tests/resources-svg-watcher-contract.md` |

联系人资源 descriptor 的 generation 由 `ResourceBridge.ContactAttachmentResource` 严格解析并随完整身份保存在原件 lease；原 authenticated transport 拥有读取与新 presentation 的核验。新版/legacy wire、reset 拒绝和独立合成附件载体验证边界见 `tests/resource-html-viewer-contract.md#contact-attachment-generation-admission` 与 `tests/contact-resource-uikit/README.md`。这不转移附件上传、state/journal 或 HTML anchor/global-clear 的所有权。

附件 picker 的 busy 回调须通过闭包调用原 NSH signal 的 `set`，保留接收对象；直接传递 `attaching.set` 会在真实引擎中抛出 `not a live signal`，无法进入原生选择器。`ui-smoke.test.ts` 覆盖完整 Chat 菜单取消、照片/文件连续采用和正文保留；`new-session-native.test.ts` 的 attachments 场景覆盖新草稿附件与返回重开。两者使用真实 NSH 引擎和合成 Host，不替代系统选择器及真实上传的设备验收。

普通会话与新会话的回形针菜单贴靠各自的触发按钮。iOS 使用和 WebView 原生输入栏相同的无标题 UIKit `UIMenu`，复用照片和文件的 SF Symbols。照片可一次选择最多 10 张，原生侧按顺序读入应用私有目录，草稿只持久化不透明引用。点击发送或入队后才上传，远程会话经已校验的目标 Host 写入。部分上传成功时逐份保存回执，重试复用已取得的 Host URI，只有全部附件准备好才发消息。删除或发送后随草稿持久化清理设备副本。Bot 联系人附件继续使用单份附件的回执协议。

Android 的附件菜单、首页锚点菜单和会话顶栏弹层共用 `androidMenuSurface`。弹层容器绘制主题实底与半点描边（不使用模糊 `boxShadow`），深色主题通过稍亮的面板底色和边缘区分层次。

附件加入后，仍在当前可编辑会话时聚焦原输入框，并将光标放在新插入的附件引用后。普通会话的折叠输入框会展开。Android 系统文件选择器打开期间，原生 Host 和 NSH 生命周期共用同一个前台保留标记，使选择结果仍能交给发起它的页面和草稿。
| `scripts/build-ios.mjs` | NSH 字节码、Swift Host、原生 bundle 和开发签名；`--dev` 只构建模拟器热更新宿主（`NativeShellDev` + `YURI_NSH_DEV`，不含 JS） |
| `scripts/dev-ios.mjs` / `ios/main.swift#YURI_NSH_DEV` | 一条命令起 `nsh dev --server-only --release`、安装并以 `YURI_NSH_DEV_SERVER` 启动开发宿主；仅 `#if YURI_NSH_DEV` 内调用 `connectDevServer`，生产路径不变。使用说明见 README「热更新开发」 |

## Native design

- 同一 Host 从后台恢复时保留已挂载的页面、滚动位置和最近确认的外观。Android 和 iOS 会退役旧传输与外观请求 revision，保留已经绘制的颜色、字体和系统栏样式。回前台重新确认外观时，相同的颜色和字体不重绘。切换连接、断开或重新授权时清除旧 Host 外观。已经进入应用的同一 Host 优先在事件流打开后重新读取全局目录，事件流延迟时由有界 HTTP 回读补偿。读取期间仍可操作当前页面。

- 输入区队列沿用移动 Web 的紧凑行、同一组本地化操作与状态。服务端 inbox 的拖动把手保持禁用；压缩期间显示等待状态而不显示队列编辑／引导操作。等待会话元数据和压缩期间均可编辑本地草稿，发送仍由原有会话权限和投递规则校验。队列操作失败只在队列卡片显示本地化提示，服务端错误不进入聊天正文。

- 首页标题切换任务视图与文件树，选择保存在设备上。首页和 Bot 一级页的右侧按钮共用 `OuterHeaderAction` 与 `OuterHeaderAddMenu`。首页标题、两页加号、附件、会话顶栏「更多」和连接历史行操作在 iOS 使用 `MenuButton`，从按钮位置打开无标题系统菜单。其他平台使用各自的锚定菜单。Bot 加号列出新建 Bot，首页加号直接列出可用的实例选择。标题、首屏留白和文件树卡片材质沿用移动 Web 的布局与色值。文件树用共享工作区归属规则，把主目录、附加目录和关联 Worktree 的会话放在同一列表；Worktree 名称和分支由会话元数据提供。打开会话仍使用它自己的目录。首页不逐项目枚举 Worktree；管理入口保留按需读取，分页只请求有剩余页面的目录。项目折叠按连接授权保存在设备上。
- 初始化连接页在读取已保存实例前查询设备的 `camera.canScan`；没有摄像头时显示连接链接入口。能力读取不请求摄像头权限，权限仍由实际扫码动作处理。
- Home 的系统 TabBar 叠放在页面底部，背景保持透明；各 Tab 的滚动视口延伸到 bar 后，只有滚动内容尾部使用 `onLayout` 提供的实际 bar 高度留白，不在外层增加实色 safe-area 栏。UIKit 的 navigation/tab appearance 使用系统默认材质、透明底色和无分隔线，不另画背景视图。
- 首页、Bot、计划和设置的一级页共用 `OuterHeader`。标题、操作区、正文起点和滚动折叠消费与移动 WebView 共用的 `packages/ui/src/mobile/mobileTabHeaderGeometry.ts`。NSH 在顶部安全区下方绘制同一条顶栏，滚动视口延伸到顶栏之后。Bot 的引导随列表滚动，计划的筛选随任务或历史滚动。计划切换任务和历史时，各自恢复本身的折叠进度。
- 助理页签使用当前 Host 的 Bot 快照和 Web 共用的导航排序，显示最近有消息的启用 Bot 的静态彩色头像。没有可用 Bot 时显示默认图标。iOS 将头像设为系统 `UITabBarItem` 的原色图像，Android 使用 NSH `Image`。
- Chat 与新会话的键盘避让由 `env(keyboard-inset-height)` 原生执行，输入区域与键盘保留 12pt 设计间距；键盘隐藏时使用页面自己的 `env(safe-area-inset-bottom)`。JS 不再用键盘高度/时长驱动布局动画。展开输入框仍可见的前半段收起过程保留子控件触摸；透明 chrome 容器使用 `box-none`。
- 已确认有父会话的子 Agent 在设备偏好未知或禁止向子 Agent 发消息时，以本地化只读提示及历史执行身份替换整个输入区。只读提示独立于输入栏折叠和键盘避让，实际高度沿用 transcript 的底部占位；切换到只读会关闭输入附属控件，保留原草稿。允许向子 Agent 发消息时恢复正常输入区。
- `session-work.ts` 按前台 Host 租约维护 OpenCode 活跃会话、子会话归属和 Agent shell 清单。项目与任务行显示自身和后代的运行状态，执行、停止与发送仍读当前会话自己的状态。先读取活跃集合与已启动 Location 的 shell 清单，再在现有产品事件流上合并生命周期，断线后重新读取。运行状态按原始事件序号或时间拒绝旧帧。活跃集合尚未确认时，项目页也用同一生命周期事件更新已有运行标记。父子关系仅在有活跃工作的会话上补读，shell 列表刷新失败时保留原 Location 快照。
- 产品事件流就绪或重连时，若活跃集合已在读取，合并同一在途期间的刷新请求，随后读取新快照。被取代的请求结果不发布，最新快照继续合并读期间收到的执行事件。任务未读逻辑也接收产品事件流转发的会话生命周期。
- 打开会话时先展示导航带入的标题。Chat 从已有会话详情读取及同一 Host 的 `session.updated` 完整记录、`session.renamed` 事件采用权威标题。异步总结完成后直接更新顶栏，旧事件和事件之前发起的详情读取不能覆盖已采用的更新。标题更新不触发历史或目录重读，连接恢复后的会话详情读取补齐错过的更新。AI 智能摘要生成期间，`desktop-host-pool.ts`、`state.ts` 与 `projects.tsx` 经 `session-catalog.ts#applySessionLiveEvent` 即时消费全局流上的 `yuri:session-metadata`、`session.updated` 与 `session.renamed`（并在 `/api/yuri/session-index` 在途期间回放避免被旧快照覆盖），桌面端侧边栏/Settled 行/顶栏、移动端任务卡/项目会话行及跨机远端行统一复用 `session-title-generation.ts#createSessionTitleGeneratingSignal` 与 `NativeShimmerText` 呈现高光扫动动画，到期自动停播。
- iOS 会话标题胶囊以屏幕中线对齐，与左侧返回键及右侧三点菜单留出间隔。点击标题或内嵌圆环都会打开会话信息半浮层。完整上下文详情继续由「显示上下文用量」命令打开。
- `chat-background-work.tsx` 位于展开输入区顶部，移动端与 PC 桌面端（`desktop-chat.tsx`）共用同一组件与 `sessionWork()` SWR 数据源。已脱离前台工具调用的子 Agent 与 shell 才进入胶囊与分组浮层，子 Agent 头像和文案与移动 Web 共用来源；shell 按最新用户轮次过滤，打开浮层后才按需读取缺失的命令标签。移动端点击打开分组半浮层；PC 桌面端采用液态玻璃胶囊（含单任务命令/子 Agent 速览与失焦窗口常驻）并在点击后弹出向上锚定的液态玻璃 `<Popover>`，支持在右侧工作台侧边栏标签页（`desktopOpenSubagentTab` -> `DesktopWorkbench` `kind: 'chat'`，与消息流 Tool 行和工作状态面板点击保持一致）打开子会话、在底部终端 Dock 查看后台 shell 实时日志以及行内停止后台 shell。会话里的子 Agent 工具行在子会话忙碌期间继续显示闪动，即使父工具已经返回。
- 新会话模型/Agent 目录在 Sheet 进入 interactive 后开始读取，关闭或原生呈现准备阶段不读取；同一 active 状态的草稿更新不重复加载。fork 使用原生有序分页历史核验选中消息并计算 exclusive boundary，不再要求重复读取单条消息正文；编辑/回退仍保留正文核验和 idle 准入。
- 新会话欢迎区展示已保存的快捷提示词，支持点按、拖拽排序和拖到垃圾桶移除。垃圾桶只在拖拽时出现。某一来源读取失败时保留已确认的提示词，欢迎区不会插入通用错误行或 Retry 按钮。主动操作失败使用短时通知，创建结果未知仍由原会话核对流程处理。
- 新会话首次发送原地换成 Chat，保留首发与键盘 handoff。iOS 带 handoff 的 Chat 首帧使用 `animation="none"`，下一帧恢复默认动画，之后返回仍是正常 pop。
- Tasks 浮层的窗口高度由输入框 owner 派生并作为数值传入任务列表；任务列表保留实际行高测量，不在嵌套弹层列表内另读窗口环境。相关 UIKit、headless 及构建验证边界见 `NATIVE-INTERACTIONS-VALIDATION.md`。

- 与现有 `packages/ui/src/mobile/mobileTabs.ts` 一致：项目 → 助理 → 计划 → 设置。
- 聊天由原生 `NavStack` / `NavPage` 管理，UIKit 处理返回手势和右侧操作 slot。`NativeChatHeader` 用于 Android 会话覆盖层及 desktop/headless fallback。UIKit slot 有独立坐标根，`navigation.anchor` 提供真实 surface bounds，浮层不使用局部槽位坐标。原生 `List` 使用正向时间阅读顺序（旧消息在上 `index 0`，新消息在下 `at(-1)`）：不启用 `inverted`，使用 `initialScrollAtEnd` + `maintainVisibleContentPosition`（仅在发送/流式/聚焦/键盘活跃时传稳定引用的 `{ autoscrollToBottomThreshold: 40 }`，空闲时传稳定 `{}`，使短会话和首条发送消息自然停在屏幕顶部、长会话冷打开零闪烁直达底部、空闲展开折叠块不把收起按钮卷出视口；跟底状态下当底部输入区高度或键盘高度增长时自动贴底，发送时若偏离最新端则先回到最新端并始终 `followToEnd`；同时 OTA SDK 的 `nsh-core/list.rs` 补丁确保开启 `follow_end` 保留原 `own_end()` 基线、追加未测量尾行时等待实测再滚、且 `anchor_end` 不发负向 `ScrollBy` 造成双倍回滚）。冷打开已有会话且 `more() === true` 时，`createChat` 自动向上补页（最多 3 次宽页 `40 → 80 → 100`，1200ms 超时兜底），直到可见完整轮次达到约 560pt 或至少 3 个用户轮次（`history-context.ts#hasEnoughInitialContext`），避免已有旧会话上方半屏空白；确认无更多历史的短会话不额外发请求。补页不再阻塞首帧：`historyDisplayable()`（可展示 seed，或已解析且窗口起点就是 authored user／已无更早历史）在补页开始前就放行正文，更早的页继续经 `beforeOlderHistoryCommit` 的阅读位置保持追加在读者上方；只有窗口里还没有 authored user 时才继续整段隐藏，避免最新一轮从顶部生长。开场补页期间尾行不参与 `SessionReplyMotion` 的高度锁定与弹簧补偿，冷打开直接采用实测高度。正向 `List` 下 `header` 放旧端测量槽，并按 `chat-mode.ts#headerPaddingTop` 在所有平台留出顶栏高度（NSH 滚动视图不使用 UIKit 自动 inset）、`footer` 放待回复模型头/状态/阻塞请求与输入框底部留白；`onLoadMoreAtStart` 对应顶部旧端自动分页，`onLoadMore` 仅在用户离底并手动滑回最新端后刷新 messages 域。列表没有位移时，向旧端下拉会核对分页占位是否可见；每手势最多一页，失败后冷却 1.5 秒并可由下一次手势直接重试。
- 普通会话正文左滑达到屏宽 12%（32–48pt）后松手，打开全局 `NativeSheet` 的 72% 档位。越过阈值后回撤到打开距离的 65% 以下会取消。手势只在取得 responder 后暂时接管正文触摸，结束或取消后恢复正文滚动；缺失结束事件按最后一次移动时间取消。键盘、正文选区和其他业务面板打开时暂停会话切换手势。列表的滚动与下拉关闭交给共享 Sheet。
- 打开对话时，`showChat` 一次更新原生导航栈，保留原有的一级 Tab 页面并将目标对话放在它上面。会话切换、fork、搜索、子会话、通知和新会话首发共用此规则，返回一次即可回到原有 Tab。
- 会话切换器复用首页的活跃任务列表、行操作、顺序、分支与状态展示。顶部仅有新增按钮，iOS 26 使用液态玻璃。选中当前会话只关闭浮层，切换会话或新建在关闭完成后导航。两处列表每次展开 30 条，滚动到末尾自动继续，归档分页沿用当前游标和请求保护。半浮层重新打开可复用同一 Chat 内保留的任务读取快照。
- 四 Tab 使用 `nsh/mobile` 的系统 `TabBar`。iOS 26 起，普通会话编辑卡通过 `SessionComposerGlass.swift` 挂到交互式 `UIGlassEffect` 的 `contentView`，系统负责按压光晕和缩放。原有编辑器、语音手势和工具栏随卡片保留，iOS 旧版及 Android 沿用各自的材质降级。
- Android 展开输入工具栏以移动 WebView 几何为基准，附件和听写、Agent 和模型、发送和停止的尺寸约增加 6%。Agent、模型及发送区在按钮上下留出额外点击范围。
- Android 收起的输入条为约 47dp 高。发送不可用且无需显示停止或提交进度时，草稿预览占用释放的空间。发送和停止的圆盘与展开态同为约 25dp。
- Android 历史 Changes 卡片使用约 30dp 操作行和 34dp 文件行。标题和操作组在横向空间不足时可分两行，增删数字等宽显示。
- Android 输入框对齐移动 WebView 的纯色材质。浅色使用主题背景，深色将主题前景色按 8% 混入主题背景。展开、收起、普通会话、新会话、Bot 和问一嘴复用该材质。浮动 Tab、项目卡片、顶栏按钮、菜单、Toast、展开的 Select、输入候选和模型／Agent／项目／分支选择面板使用主题实底，列表透明。Android 不使用背景模糊、带模糊的 `filter` 阴影、模糊 `boxShadow` 以及 `borderCurve: 'continuous'`：背景模糊每帧重录背后内容并模糊整块区域，`filter`/`boxShadow` 增加离屏模糊，连续圆角在 `Box.drawInCorners` 触发多遍离屏角区裁剪。共享 iOS 材质在 Android 用 `androidFloatingSurface()` 等实底覆盖，助理气泡的浅色阴影画在 SVG 内。`android-surface-cost.test.ts` 扫描生产源码（覆盖 blur、连续圆角、未守卫 `boxShadow` 与 Tailwind `shadow-*` 模糊阴影类），Android 0.8.0 SDK 构建脚本（`scripts/build-ota-sdk.mjs`）在原生层统一屏蔽 `backdropFilter`、`borderCurve: 'continuous'`、带模糊的 `boxShadow`（保留 `blur <= 0` 的焦点 `ring-*`）及 `filter: blur/drop-shadow`（保留色彩矩阵）。Android Host 根据原生滚动开始及最后一次滚动后 120 ms 发布状态变化，用于在滚动和页面切换时暂停循环状态动画。会话正文的 Android 闪光文字使用原生透明度脉冲。顶栏弹层复用 NSH Popover 的坐标与触摸遮罩，UIKit slot 使用 `navigation.anchor` 和原生触摸去重。
- Android 会话页隐藏系统 Toolbar，由 `NativeChatHeader` 按 Web `MobileDetailNavigation` 布局绘制一层顶栏：16dp 边距、约 59dp 内容行、约 42dp 按钮、15dp 基准字号的居中单行标题及单层渐隐。渐隐跟随已有会话滚动进度与顶栏一起收起，收起时释放触摸与无障碍焦点；返回仍走 `NavStack`。390dp 的 Android 35 模拟器已核对移动 Web 标题区域和按钮位置、深浅主题、菜单、上下文及返回。真实设备的帧时间、系统字体与 Web 字形的差异仍需设备侧核验。
- Android 其他所有二级 `NavPage`（设置子页、Bot/任务编辑、项目详情、新会话、向导等）也在 `navigation-page.tsx` 统一隐藏系统 `Toolbar`，叠放共用会话顶栏几何和 `headerFadeStyle` 28dp 透明渐隐遮罩的 `AndroidDetailHeader`。导航栏右侧图标按钮在 Android 采用 `bg-card border border-border/50` 与悬浮返回按钮材质统一。返回按钮在 `popOnBack !== false` 时通过 `NavigationBridge.java` 的 `navigation.back` 桥接调用 `NshView.handleBack()` 退栈，`popOnBack === false` 时直接走 `onBackPress` 保护未保存改动。可滚动页面传入 `overlayContent` 让正文穿过半透明渐隐遮罩，并通过 `navigation-inset.ts`（`androidNavigationHeaderTopInset`）自动叠加顶栏首屏留白；非滚动页由 `NavPage` 自动补齐 `paddingTop`；`NativeSheet` 内部通过 `AndroidNavigationSheetProvider` / `AndroidNavigationHeaderInsetProvider` 重置安全区与顶距，避免半浮层内嵌套 `Scroll` 或 `NavPage` 双重留白。
- 工具组、reasoning 和 shell 输出的缩进竖线与 Web 同源，由 `nativeToolThemeTokens` 将 `tools.border`（缺省为 `interactive.border` 30%）再乘 40% 不透明度，Host 快照到达前回退为普通 `border` token。Activity 外层展开后直接排列正文和工具组。普通会话的 assistant 正文使用主题 `chat.assistantMessage`，缺省时使用 `surface.foreground`。reasoning 正文使用次要文字色。工具组标题、摘要和图标消费当前主题的工具色投影，耗时栏和工具展开箭头使用次要文字色，展开箭头叠加 70% 不透明度。Activity 与工具组按下时使用 Web 悬停同款的 6% 前景色底。
- 顶部遮挡按 Web `--yuri-mobile-header-fade`：页面背景 85% 不透明，保持到 safe-area-top + 35%，再渐隐到透明；没有实色背景和底边框。四个一级页在首次 48pt 滚动内让标题与按钮沿同一条曲线缩放，渐隐层随进度从 0 到 1。`outerHeaderHeight` 和 `outerHeaderContentTop` 只取决于安全区及共享几何，一次手势期间不改布局高度。会话页 iOS 由 `ios/ChatHeaderEdge.swift` 关闭系统 scroll-edge 玻璃后绘制渐隐，Assistant 对话（`fade={false}`）不画 UIKit 渐隐；Android 用 `chat-header-fade`。NSH 的 `maskImage` 只在 iOS/web 生效，Android 会忽略（退化成不透明色块），因此共用的 `outer-header.tsx#headerFadeStyle` 在 Android 改用 `backgroundImage` 的 RGBA 渐变（`headerFadeGradient`，终点同色 alpha 0），助手对话的 `AssistantHeaderScrim` 同理。壁纸的两层 `maskImage` 在 Android 仍被忽略（仅影响 6% 透明度的线稿着色）。
- 界面不显示“加载中”类文字。读取期间保留已有内容或留空，需要时只用无文字的转圈；`common.loading` 只用于这些转圈和控件的无障碍标签。Projects 首页与助理目录的 `refreshing` 只由用户真实下拉驱动（各自 `pullRefreshing`），后台/定时刷新不触发原生 RefreshControl 撑开内容；下拉松手后的原生菊花保留，刷新结束（或页面退役）即复位。
- 四个首页 Tab 首次访问时挂载，随后切换只隐藏容器并隔离无障碍树。项目/工作树展开状态、目录显示条数、助理与设置搜索、计划筛选与当前历史分页随页面保留。`active` 由所选 Tab 和导航顶层共同控制，隐藏会退役 page-operation。连接 ID、URL 或授权身份变化时重建四个页面。
- 首页和会话切换器的任务列表消费同一连接的 session-index、置顶顺序、live running/待处理请求和未读状态，并跟踪索引头成员与可选 `time.settled`。运行中成员在 `sessionWork` 权威时由事件驱动；页面自己的回退列表在权威期间同步为它的 `executing`，前台恢复或重连暂失权威时回退到最后一次权威结果，不会回到页面首次读取的 `/api/session/active` 快照，已完成的任务不会重新显示为运行中。普通项目目录分页不会把尾部旧会话变成活跃任务。任务按当前展示页的项目按需查轻量 Git 状态，保留已确认的分支直到新的权威结果；Worktree 行优先使用自己的分支元数据。未置顶任务优先显示待处理请求，其余按活动时间倒序，未读只影响标记和筛选。滚动进入视口的列表末尾自动展开下一页，关闭任务视图不再派生卡片。
- 外层任务状态由前台 Host 的单一 `sessionWork` owner 核验。完成事件立即更新运行成员。已有运行任务时，索引版本通知会合并触发一次权威回读，通知也缺失时按 15 秒间隔核验；会话读 `/api/session/active`，Shell 只核验已显示运行的目录。回读失败保留状态，成功的空结果清除已结束的工作。空闲和退到后台时取消定期核验，回读不刷新对话内容。
- 任务卡的运行状态由实时会话、后代和 Shell 决定。会话自身优先使用 Host 的 `session.execution.started` 事件时间，其次复用 WebView 远程任务的会话索引时间。只有后代或 Shell 在运行时，使用当前活跃工作中最早的可用 Host 时间。Host 没有起点时，显示客户端首次确认持续运行后的时长下限（`≥`），实时状态结束后清除该下限。会话覆盖任务页或同一 Host 的应用切后台时保留最近已知状态与起点。后台退役读写和事件租约，回前台用新租约重新确认状态，成功的空快照移除对应的运行标记。切换 Host 或重新授权会清理保留状态。定时器仅在任务页可交互且应用在前台时运行，恢复后从原起点按实际时间计算，到达下一秒或分钟时更新同一个文本节点。
- 项目首页「置顶」仅展示手动置顶的会话，列表为空时隐藏。运行中和未读状态在会话行显示，置顶区的计数和拖排范围按置顶成员计算。
- 已归档筛选合并现有 `archived=true` 分页与 Host 索引明确提供的 settled 记录，以已加载记录的归档/settle 时间排序。仅筛选可见时读取；搜索覆盖或切换筛选保留已加载页、游标和失败状态。真实归档卡片复用 `createSettingsArchiveRestore`，按会话自身目录恢复；回读失败保留卡片并在原行显式重试，确认后只移除该卡片，不重置列表游标。
- 任务列表沿用 Web 的全宽平面行、更多菜单和完成态插画。点击、长按和侧滑共用动作准入：运行、待回答或待授权任务不启动新归档，明确重试才进入已有确认流程；横滑只改变当前行，后一行打开时关闭前一行。分支未加载时显示占位，确认非 Git 才显示项目路径。
- 普通会话与 WebView 共用 Host 的 `/api/yuri/session-unread` 与 `yuri:session-unread-changed`。前台首次连接、产品事件流就绪、客户端或上游重连、未读版本通知触发快照读取。临时错误最多重试两次，期间保留上一份快照。保留挂载的项目与任务页随前台 Host 代际切换未读订阅；桌面端由各 `HostRuntimeInstance` 独立持有 per-Host 未读与阻塞 attention，多窗口共享同一 Host 订阅且按窗口槽位与焦点状态门控已读确认，不同 Host 互不退役。后台任务结束后，实时完成标记先显示未读，最多保留 15 秒或直到 Host 接手，数量与已提交记录取最大值。当前打开且聚焦的会话只确认所见版本，写入失败恢复 Host 标记，显式手动未读保留到再次打开；远程会话在打开、右键切换及活跃查看期间同步目标 Host 的 `/api/yuri/session-unread`。明确不支持该接口的旧 Host 使用原有本地标记。
- 任务侧滑读态使用中性 `surface.muted`，归档独立使用 Web `solid-destructive`；全滑第一次越过阈值时由 `nsh/mobile` 给一次中等触感，操作仍在松手后触发。任务「更多」仅改本地内容分组和初始内容高度，继续由 `NativeSheet` 的真实 UIKit dismiss completion 放行已选动作及原目标授权复核。Active 权威空态（含只剩置顶）与 Web 共用插画，CTA 调用 ProjectsHome 已有新建入口。公开会话分享在 Web V2 同样关闭，不用原生单条消息分享替代。
- 移动 WebView 和 NSH 的未读、已归档筛选确认无结果后，居中显示同一张任务清单插画和「没有符合条件的任务」。新建会话按钮只出现在进行中的空状态。
- NSH 的项目首页和 Bot 首次创建引导沿用移动 WebView 的图标与文案。Bot 空对话使用该 Bot 的头像、名称和说明。计划页与单个计划的历史列表共用带历史图标的空状态。文件读取失败和插件应用列表沿用 Web 的预览插画，原有重试动作由各自页面处理。
- 文件树和任务卡从同一份项目设置读取自定义或自动发现图标的版本，经 `resources.read` 的 `projectIcon` 来源提交项目 ID、版本和当前授权。iOS 和 Android 在原生侧构造固定 `GET /api/projects/:projectId/icon?v=…`，Direct 和 Relay 复用现有认证字节读取。只把 5 MiB 以内、MIME 受限的图片编码交给本地 NSH `Image`。每个授权的同一版本合并读取，使用有限内存缓存，和附件缩略图共用单并发队列。页面被会话覆盖、切到其他 Tab 或同一 Host 的应用切后台时保留已显示的图标，取消该视图对未完成读取的订阅。回到前台仅以新租约继续缺失的图标读取。缺少元数据、请求失败或解码失败时显示已有内置图标。Host、授权或版本变化时切换图标绑定并忽略旧结果。
- 索引持有的普通任务和 settled 卡片使用 `POST/DELETE …/settle`。索引快照省略 `supportsTaskSettle` 时沿用已知能力，初次连接可以通过现有接口执行任务归档。Host 明确返回 `false` 或接口返回 501 后收起任务归档动作。归档置顶任务时由同一 Host 事务解除置顶；卡片等权威索引回读再换分组。写入失败保留原行，重试先读索引；已确认的写入只重试读。真实归档完全独立，缺失的 `time.settled` 不作推断。
- 首页的实例入口切换整个已保存连接，提交时核对当前页面仍有效且目标仍可用。Remote Project 通过 `/api/hosts` 发现，未启用 Hub 的 Host 返回 `supported: false`。远程草稿、会话、模型目录、文件和 Changes 携带 Hub、目标 Host、实例及作用域代际，由 iOS 与 Android 原生桥验证后通过 Hub 转发。会话目录与文件夹、置顶、未读使用同一目标身份。远程工作区创建使用目标 Host 自己的工作区 ID。远程首条消息在中断后重新打开草稿时沿用已创建会话和输入 ID，再通过回执确认投递。远程回合的 Changes 卡片向目标 Host 读取 diff，内存缓存按该目标和授权代际分区。
- 有已注册 Remote Project 的页面在可操作时与远程会话共享同一条认证 Hub 事件流。Host 状态及会话、工作树变更通过事件标记目录过期，再从 `/api/hosts` 和目标目录读回权威状态。无远程项目时无需打开聚合流。最后一个使用方离开时释放事件流。
- 「关闭项目」经当前 Hub 删除 Remote Project 引用。目标 Host 离线时也可操作，确认和写入绑定同一 Hub 连接租约。
- 「多项目」暂存的目录与名称绑定当前机器，切换机器会重置暂存。远程工作区至少选一个目录并填写名称才能提交，主目录按首次暂存的顺序确定。已有远程工作区在所属机器编辑路径和主目录，目录列表独立滚动，取消和保存固定在面板底部。当前 Host 的本地工作区支持零目录创建。
- Remote Project 的工作树菜单使用目标 Host 列出的真实 checkout 路径。移除前确认目标不是主 checkout，从目标目录读完分页并归档属于该 checkout 的会话。确认每条归档回执后才请求目标 Host 移除工作树。源项目目录和所显示的工作区子目录分别保留，防止把子目录当成 checkout 提交给 Git。
- Remote Project 图标编辑使用原生文件选择器和目标 Host 的图标路由，上传、发现和移除均以目标项目 ID 提交。Android 选取图标复用附件选择器的前台保留和 Host 校验，最多读入 5 MiB，图标字节直接交给当前编辑器。收到目标回执后再更新 Hub 引用，让项目卡片按图标版本重新读取。操作完成后保留当前编辑器及其他未保存字段。Hub 写入失败可重试同步该回执。
- 任务的远程归档页逐目录读取目标 Host 投影的 `time.archived`。空页带游标时仍可加载下一页，恢复后按目标 Host 的会话回执更新列表。
- 原生项目首页和会话切换器复用 PC 的项目排序。首页按当前 Hub 的 `hubProjectLayout.order` 混排本地和远程项目，再应用 `projectSortOrder`，并向同一 Hub 写回菜单排序和折叠。会话切换器按同一规则排列远程项目卡片。当前 Hub 的 `yuri:project-order-changed` 通知触发设置读回，失败时保留上次确认的顺序。纯本地 Host 也能应用 `projectSortOrder`。任务视图合并两侧会话，按置顶、待处理状态及活动时间排序。首页和会话切换器的远程项目卡将主目录、附加目录和 Git 工作树的会话合并到一张按项目分页的列表。工作树信息显示在对应会话行内，工作树管理从项目菜单进入。远程多目录工作区从项目的新建入口选择成员目录。会话和子会话继续使用各自实际目录，底层分页游标也按目录保存。会话拖排复用原生长按手势，在相同工作目录和文件夹归属内向目标 Host 提交顺序与活动基线。移入文件夹走会话菜单和批量菜单。批量归档、删除或移入同目录文件夹只提交到选中的目标。工作区路径编辑由目标 Host 校验，名称、内置图标、强调色和图标背景走项目元数据更新，版本化图标复用原生缓存。
- 远程项目 HTML 可从文件预览全屏打开，文件及子资源通过工程目录和授权代际校验。聊天及 Markdown 中的回环链接通过目标 Host 访问，资源凭据留在原生桥。远程 GUI 文件渲染沿用目标 Host 的插件清单、代码版本和文件接口，存储及代码缓存按 Hub、目标与授权代际隔离。iOS 17 起，远程 GUI 文件和 localhost 预览可通过独立 WebKit 数据仓使用目标 Host 的 SOCKS 租约。HTTP 回环 IP 字面量预览经原生只读 scheme 承接同目标绝对 GET，经专用 SOCKS 租约承接相对及同目标绝对 `ws:`，保留握手的目标 Host 和子协议。字面量绝对 POST 与 `wss:` 仍有平台限制。Android 远程 HTTP 回环预览通过每个预览独立的原生监听，将同源 GET、HEAD、POST 和 WebSocket 转发到已选地址。直连和 E2EE Relay 都使用捕获的目标实例及授权代际，预览关闭或 App 进入后台时释放监听与连接。Android GUI 插件的网络模式仍为直连，文件读写和 RPC 通过目标 Host 的原生桥。
- ProjectsHome 的外层无 padding View 只拥有可用宽度、452pt 上限与居中；内层 stretch View 唯一拥有固定 18pt 水平 inset、density 间距和原有 content 测量 ref。左右 safe-area 仍归 application，Scroll 的刷新、拖排租约和底部 Tab 内容 inset 不变。`projects-native.test.ts` 用真实 headless mount frames 覆盖四档 density、竖横屏和大屏；headless 原样布局本身对称。实际 UIKit 的 `7561343c` 快照仍观察到 toggle x18/w286、menu x304/w36，故该容器调整未通过 UIKit 验收；扁平 AX 没有 card/Scroll 祖先，不能由菜单右缘推断真实 card frame。下一步的独立原生对象几何、三种最小布局与原 NSH ref/onLayout 对照载体见 `tests/projects-insets-uikit/README.md`，不得将 headless 或构建通过替代实际 UIKit 左右 inset 验收。
- `8ce285d6` 的三种最小布局和独立真实 ProjectsHome 已有 UIKit 原生对象报告：root/Scroll/content 宽402，card x18/w366，native/core 差0；这排除了当前“通用 Scroll percent/padding 缩窄”解释，却不证明完整 Home/Nav/Tab＋canonical appearance 的相同结论。`build-full.mjs` 的完整 history normal 载体保留原 App 和 Host，只在冻结副本观测 Home 祖先、Projects card/toolbar 及 appearance/theme override 同步前后；packed JS 标记和 ProjectsHome 函数实际调用的原生消费回执必须同时成立，不能单凭 source SHA 确认运行源。
- Home 的 Projects Tab 明确使用纵向 flex，保活的 `ProjectsHomeSurface` 占满宽度。`projects-insets-native.test.ts` 直接抽取原 Home Tab JSX 与 ProjectsHomeSurface Fragment 核对引擎布局。
- Chat 与新会话的编辑器、`@`/`/` 候选各有一个材质 owner。编辑器和 List 透明，由外层提供平台材质。两种候选都位于输入框上方的 Overlay，不参与 transcript 布局。触发、模糊排序、图标和候选文本复用 Web 纯逻辑；`composer-reference-keyboard` 共用范围/Host CAS 与单一键盘 admission，Tab 仅插入、Enter/点击仅执行已接线的本地动作，IME/选区/失焦/后台释放候选与快捷键。
- `@` 与 `/` 候选 List 显式设置 `keyboardShouldPersistTaps="always"`，使 iOS/Android 在编辑器聚焦时直接向候选行交付点击；`keyboardDismissMode="none"` 仅控制拖动，不能替代点击策略。否则默认点击收起键盘会触发失焦并退役候选。`composer-autocomplete-native.test.ts` 同时检查真实引擎 mount 中的 `ScrollBehavior.keyboard_taps: Always` 和选择回填；headless 点击本身不覆盖系统键盘拦截，UIKit 自动化也不替代真实软键盘/Android 设备验收。
- NSH 0.8.0 在桌面指针点出输入框时结束编辑。发送与停止按钮的容器、展开手柄和可移除的草稿附件显式保留输入焦点，容器的标记不改变按钮的焦点属性。
- 会话、新会话和计划任务提示词的候选行共用图标渲染。`@` Agent 复用同名 Agent 的主题头像，技能、会话、文件和目录使用 Web 候选行的 sprite。`/` 图标的形状和颜色由共享候选模型提供。
- slash 目录只在浮层挂载时派生，不截取前八条；读取失败保留现有候选且仅显式重试。本地目录包含七个 magic prompts、`/model` 与 `/new /undo /redo /fork /timeline /compact /btw`；`/init` 仅已有空会话提供目录入口，执行仍归真实 Host command。summary 限已有会话，其余六个 magic 允许已有会话或未发送草稿；Host metadata 的保留名称（含当前上下文不可用项）不重新作为本地能力出现，skill-source 不进入 slash。`/reload` 不作为手机本地动作，Goal 继续归原生命令 owner。
- 候选点击/Enter 只即时执行已装配的 new/undo/redo/fork/compact/model/btw，Tab 只插入；timeline、init 与 magic 选择仅插入。两种提交入口共用 `composer-command-router`，精确匹配 leading token 和可选 icon slot。按 Web `handleCommandSelect`，非 BTW 本地候选以带 icon slot 的命令整体替换正文并清其中 inline references；BTW 只替换 token。外置附件、inline-comment drafts 和 queue 不归该正文操作所有。即时选择先完成插入，再以裸命令 preset 提交；BTW Enter 因此只打开侧聊，尾随问题只有 Tab 后手动提交才发送。立即动作按 Web `consumeImmediateCommandText` 清整个正文；手动 `/model` 与 `/timeline` 提交则保留完整正文。新会话 `/new` 幂等保留当前未发送页面及同一 durable owner；Chat `/new` 走与 header 相同的未发送草稿导航，不创建远端会话。
- 新草稿 `/compact` 按 Web 无 session 分支落入普通首次发送，而非本地 compact handler：只由既有 new-session owner 创建并移交一次，在 handoff 后核对 Host command/skill metadata，按 Web 优先匹配 skill 并使用现有原生 skill attachment，再取已注册 built-in command、非 built-in command-reference prompt，确认为空才走普通 prompt。metadata 失败保留 receipt，不当空成功；没有新增 compact 专用 create 或后台循环。候选即时提交以现有 `preparedText` 保存 Web preset，原始正文/引用快照与既有 revision cleanup 不变。
- 首次 admission 的 source journal 区分 `preparing`、`unknown` 与 `acknowledged`。metadata/编译未派发失败后，只有同 receipt/inputID 的 destination pending 明确 `uncertain:false`、草稿存储 ready 且 source 准备写入已确认，显式 Retry 才能继续准备及首次发送；派发结果未知、旧 unknown、存储结果未知或缺失 pending 仍仅核对，不重放。原 `chat-send-retry → admission.run` 入口不变；源清理只在真实 ACK 后执行，不能靠清 unknown 解锁。合同及实际 Retry 回调回归见 `tests/composer-local-commands-contract.md`。
- Chat 的 undo/redo/整会话 fork 直接调用 `history.sessionActions`，compact 后台交 `chat.compact` 的 receipt/admission/barrier，不保持 composer submit flight；历史 unknown/idle 与 compact queue/steer 约束仍由原 owner 执行。BTW 在主发送前由独立 captured-lease owner 接纳，成功后仅按真实 `draftRevision()` CAS 清正文；引用拒绝保留完整原稿，附件/队列不转移。BTW 的 Sheet 稳定挂载，owner 退役不提前销毁关闭中的 presentation；Timeline 复用原 history props、messageFocus 与 compact-latest 的同一 List writer。聚焦生产回调证据与 UIKit 待验路线见 `tests/composer-local-commands-contract.md`。
- 普通会话正文有原生字符选区时，底部操作条覆盖输入区，清除选区后恢复同一编辑器。选区引用只加入所选的主输入框或 BTW 输入框，支持移除。主会话引用在发送时进入持久化的待确认快照，重试沿用原引用与消息 ID；斜杠命令保留暂存引用。BTW 复用会话原生消息渲染、发送／停止按钮和朗读，侧聊的引用随当前问题发送并保留在重试中。
- 原生主题读取当前 Host 的 canonical appearance，使用 Yuri 主题原始色值和透明度映射 surface、interactive、status 和 chat 色。旧本地 Storage `appearance` 不覆盖 Host；设置颜色模式写入 Host 后回读。失败保留有效快照并提供本地化重试；Host 切换清除旧覆盖。主动作保持中性实体按钮。
- `i18n.ts` 复用 Yuri 已有的十种语言字典；系统语言由 NSH `locale()` 提供，选择字典时接受大小写、连字符及下划线变体。与当前 Web 文案存在差异的简繁中文 Skill 溢出摘要在原生字典入口覆写，按总数显示。普通偏好使用 NSH Storage，连接凭据留在 Keychain。
- GUI 初始主题上下文复用共享 CSS 生成器与显式 runtime 的存储键编码。共享生成器只读取轻量 runtime registry，不导入 desktop transport；GUI 偏好键通过 `instanceScopedStorageKey.ts` 生成，不初始化浏览器存储、品牌迁移或连接状态。原有浏览器存储键与 VS Code typography 选择保持不变；依赖图回归拒绝这些浏览器模块及未解析 alias 进入原生上下文。
- Bot 静态头像调用现有纯 `assistantAvatarSvg` 导出，保留已保存 recipe 的造型与颜色。TS 配置包含 DOM 类型以检查该共享模块的其他函数签名；客户端不调用它的浏览器渲染器。
- Bot 动画仍用同一 Host、Bot 与 recipe 共享帧时钟。每个头像只向隐藏的 Image 提交一张待解码帧，加载成功后切换可见层，保留上一张完整画面，解码忙时合并中间帧。发送飞入期间，对话内头像保留已绘制帧，延后新的头像动画采样，落地或取消后从原动画状态继续。
- Bot 目录与对话使用新版 Web 的 Telegram Web K 原始线稿（共享 `ui/src/assets/assistant-wallpaper`，附原始 LICENSE）；原生以固定504×1036pt tile 和两层主题 tint/gradient mask 绘制，图层不接收触摸。整张壁纸的合成 opacity 固定为6%，mask 只负责渐变方向；Android/iOS 都保持淡线背景，不能仅依赖 mask 的 alpha 限制花纹强度。Home 在 safe-area 和 TabBar 外的页面根承载一次，独立 AssistantHome 可自带壁纸；不随列表滚动，也不新增请求、动画 clock 或 scroll writer。目录置顶居中，普通卡片20pt圆角、无边框，深色使用背景混6%白、浅色混3%黑与轻阴影；名称和最新消息各单行省略，沿 Web 移除右侧相对时间。
- iOS 各级页面通过 `navigation-page.tsx` 和 `ChatBackButton.swift` 将返回按钮固定在所属导航栈根视图的安全区左上方。推入、点击返回、侧滑及取消侧滑时，按钮只在原位淡入淡出。NavStack 继续处理手势，各页的返回回调、确认和拦截规则继续生效。普通会话的按钮随滚动顶栏收起。Bot 页隐藏 UIKit 导航栏，避免覆盖可点击的头像和名称。
- iOS 普通会话由 `ChatHeaderEdge.swift` 在顶栏渐隐层上按页面中线布局玻璃标题胶囊。胶囊内文字两侧预留对称空间，圆环放在右侧留白中。长标题单行省略，胶囊随顶栏一起收起。
- iOS 远程桌面使用页面的 NSH 返回项。连接历史、全屏 HTML、模型档位、Changes diff 和文件浏览子视图使用 NSH 导航栏的 UIKit 返回项，点击仍交给各自的导航或预览清理流程。Android 保留页内按钮作为降级路径。
- Bot 对话使用固定单行的 NSH `Input`，iOS 由 `UITextField` 提供输入、选区及键盘。iOS 26 的附件圆钮和输入框平时分开，按住时玻璃材质高亮并分别放大，由 `UIGlassContainerEffect` 随间距收窄产生粘连。松手或取消后高亮淡出，两块玻璃回弹分开。减少动态效果时保持静止。UIKit 被动观察触摸，编辑和附件菜单继续由 NSH `Input` 和 `MenuButton` 处理。已选附件在上方预览，键盘发送键沿用 Bot 草稿与发送流程。
- Bot 对话由页内顶栏定位 56pt live 头像和渐隐层。iOS 和 Android 的头像均从顶部安全区向下留 8 个布局单位。顶栏沿用移动 Web 的半透明主题渐隐，从顶部 95% 不透明度渐变到名称下方的全透明。iOS 和 Android 的页内返回按钮与头像居中对齐。点击头像或名称打开 Bot 设置。历史区顶部和两侧使用同一页面的安全区。联系人正文独立投影，只接收正文、文件及会话／Bot／计划卡片，跳过内部 settle 标记和普通会话 Activity。日期分隔与同轮接角跟随可见联系人消息。发信使用 Bot 头像配色和纯文本，时间在末行预留；来信 Markdown 保留原生选择、链接和复制，时间仍有底部预留区。独立图片不画文字气泡外轮廓。组头像显示在组末尾，跨可视区的 sticky rail 尚未复刻。
- Bot 对话的收发气泡沿用 Web 的本地时间，固定显示 24 小时制 `HH:mm`。
- Bot 对话中的会话、Bot 和定时任务卡片四角统一使用正文气泡的 18pt 大圆角。正文气泡继续按分组绘制接角与尾巴。浅色主题沿轮廓绘制轻阴影，深色主题去掉阴影。轮廓测量只更新装饰层，卡片尺寸与点击区域仍由卡片本身决定。
- Bot 对话的展开和折叠输入栏共用原生附件菜单，模型在 Bot 设置中配置。Bot 设置正文沿用共享分组，已取得的计划任务在读取不完整时继续显示，页面返回由顶部导航处理。
- Bot 对话输入框在 iOS 和 Android 由原生多行控件按实际换行展开，最多显示五行。到达上限后在输入框内滚动，删减内容后随之收起。回车插入换行，右侧按钮发送。键盘避让沿用原生 inset，聊天页按输入区实测高度沿用原有的历史跟底规则。
- Bot 的文字和附件提交在 durable write-ahead 后展示临时消息，以服务端回显的同一 `messageID` 接回历史。提交时清空同一修订的草稿显示，保留原编辑器焦点，失败后恢复原草稿。助手的文件消息继续使用经原发送路径验证的不透明附件描述符。减少动画、用户开始拖动、页面退役或落点超时均会停止飞入；滚动继续归原生正向 List。Bot 的会话、Bot 与计划卡片共用宽 304pt、基准高 148pt 的框架，各自显示状态、模型或计划时间。同一页面租约下，本地会话卡按真实目录合并分支读，分支事件和重连会更新已挂载卡片，读取失败保留当前租约的上次成功结果。卡片点击复用原导航，远程会话卡携带 Host 身份时禁止回落到本地同 ID 会话。真实 Host 长历史仍需验收。
- 独立原生组件载体 `assistants-workspace-native.test.ts` 覆盖联系人正文、隐藏内部标记、发送过渡和卡片渲染。UIKit 模式使用 `NSH_ASSISTANT_WORKSPACE_IOS=1`，可用 `NSH_ASSISTANT_WORKSPACE_DEVICE` 选定测试设备。
- Bot 和普通会话共用 320ms 发送过渡。文字从输入位置滑出，横向滑动与向上抬升分别缓动。跟随最新消息时，新行一次提交完整占位，并根据正向视口实际吸底滚动量（`bottomScrollDelta`）仅对需要上移的已挂载旧行施加同步视觉补偿（短会话顶部对齐时旧行不位移）。过程中不逐帧重算列表行高，滚动偏移仍归正向 List 管理。完成时释放临时占位，正文沿用同一消息行。处理中指示独立读取执行状态。`scripts/benchmark-send-animation.mjs` 在 iOS 模拟器测量两种会话的动画时长、JS 帧间隔和行高更新次数。
- Bot 和普通会话跟随最新消息时共用列表位移缓动。新回复、流式正文和处理中状态以完整高度显示，列表行以原生位移跟上新布局。用户拖动、离开页面或启用减少动态效果后直接采用自然布局。
- Bot 迟到回复的来源摘要由历史行投影按同一 Bot 的 `turnID` 计算：只有前面已有较新的用户消息、且原问题确实存在于已加载历史中才显示。普通相邻回复、同一连续回复段、错误及自动通知不显示。较早页补齐来源时保留现有 List 行键；实时回复复用原 token 批次与 contact 快照核对，不新增请求、发送字段或滚动 writer。聚焦用例覆盖分页采用、实时身份和 headless 摘要渲染；UIKit 阅读锚点仍待验。
- Bot 刷新最新历史页时，页首之前仅拼接已由历史确认的旧消息。未确认的流式回复继续显示在尾部，服务端以同一消息 ID 返回正式记录后，由正式记录的序号确定位置，保留消息行键。
- Bot 用户行的排队标记仅来自现有前台 `/api/yuri/assistants/snapshot` 的带修订号、完整有序 `activeContactTurns`：跳过队首，只按 Bot／消息／回合三重身份匹配已核验历史中的等待用户行。仅有 `activeContactTurn` 的 Host 不显示。发送 ACK、直播开始和文字 delta 不添加标记；结束事件只撤销已知匹配项（队首结束则等待重新核验整段），旧快照不能恢复已撤销标记。分页只读历史，不另读状态；复用原状态刷新及重连，不新增 timer 或普通 Chat 订阅。
- 置顶 Bot caption 使用112pt tile 内96pt的明确文本区（对应 Web 两侧各8px inset），名称单行、居中、尾部省略，不以缩字号或截取字符串适配。normal 行仍使用剩余宽度的 flex 文本。联系人主体由同一个原生 View 同时拥有 Press/LongPress，不能将 long-press 放在拥有独立 press recognizer 的 Button 外层；SDK Button 不公开 LongPress。侧滑 edit/delete 仍用 Button，AX actions 不变。独立 Row、真实 AssistantHome/List 通路及完整7f4fc51e应用普通Bot即时rail已有真实UIKit证据；AX仅暴露父row不能推断rail不可见。实际点击、无Host写入、refresh close与AX custom actions仍未完整签收，逐项合同见 `tests/assistants-pointer/ACCEPTANCE.md`，fixture与SDK路由依据见 `tests/assistants-pointer/README.md`。
- Bot 目录的 `List.children` 只创建一次可复用 cell；卡片必须持续读取 entry accessor，正文、头像可见性与动作共享当前条目。改绑、快照替换、generation 或禁用变化取消未完成触摸并关闭 rail，迟到回调不能操作替换条目；release/terminate 明确结束活动触摸，press 回调 token 随新触摸和绑定退休失效，完成 swipe 后的刷新不阻断当前无触摸动作。联系人菜单沿 Web 长按入口打开既有原生 ActionSheet，普通行保留侧滑编辑/删除，不另放 more 按钮。原 row View 以公开 `accessibilityActions/onAccessibilityAction` 提供 activate 与菜单动作；其明确 AX 来源不借用触摸 suppression，旧绑定的 AX 回调仍失效。会话 header 的独立设置入口不变。Node/VM 回归见 `assistants-cell-reuse.test.ts`，不替代 UIKit 实际行 frame、长按/侧滑和 VoiceOver 操作验证。
- Bot 目录的最新消息摘要复用 Web 的 `getAssistantMessagePreview`。图片和链接显示描述文字，附件名称及卡片标题保留原样。
- 普通会话与助手的展开和折叠输入栏共用 `chat-hold-to-talk`。消息占位文案固定为「输入消息，按住转文字」，不随焦点、键盘或录音状态切换。Host 开启语音输入后，草稿为空、无输入法组合文本且原生软键盘已收起时，短点打开键盘，长按 300ms 开始识别。收起键盘后即使输入框仍有焦点也可长按。触发前移动超过 12pt 放弃，录音中按下方弧面左右半区或相对起点 ±64pt 选择取消／编辑，回到中间恢复发送。仅切换意图时震动，松手才提交。麦克风点按提供转写到草稿的入口。新会话编辑页继续使用系统听写。
- 长按语音遮罩挂在当前页面的根浮层。聊天页内容在 `Chat` 生命周期内创建一次，`NavPage` 更新顶栏和返回手势时保留输入区的触摸响应器。长按的准备、录音和转写期间隐藏顶栏及返回按钮，暂停返回手势。原触点继续控制滑动和松手，识别结束后恢复导航。点按麦克风时，当前页面可照常上下滚动，转写预览在输入框内显示。再次点按麦克风结束并把最终文字追加到草稿，不发送消息或主动弹出键盘。
- 输入框聚焦或草稿含任意字符时，语音触摸层卸载，原生编辑器继续处理选择、复制和粘贴。聊天录音复用 Settings 的 `voiceRecognition` 原生传输与当前 Host 的 ASR 配置。手势、实时字幕与音量限制在本页，松开发送复用原有草稿和消息提交。离开页面、切 Host、禁用语音或系统中止触摸时撤销当前录音。原生桥每 200ms 从已有 PCM 样本计算音量，流式识别供应商提供实时字幕，批量识别供应商在松手后返回最终文本。
- iOS 录音开始和停止时会切换音频类别。正常的类别变化和新增音频设备保留本轮识别，音频设备断开、系统录音中断和媒体服务重置会取消本轮。
- iOS 和 Android 的火山 ASR 与 TTS 经当前 Host 的认证连接（直连或 Relay）向 `/api/voice/session` 申请短期票据，票据请求只含 `kind`。设备用独立的原生 WebSocket 直连火山，传输 16 kHz 录音 PCM 或朗读文本和 24 kHz 合成 PCM。票据接口缺失、返回旧版 SPA 或明确指定 Host 传输时使用现有 Host 路由。直连出错时当前录音不会降级上传到 Host。
- 会话听写配置只核验入口所需的 `dictationEnabled` 与 `sttProvider`，在内存保留当前 Host lease 下已确认的 provider，使用 `createReadSWR` 的 10 秒新鲜期。Host 发出语音设置变更时重新读取，过期刷新失败保留已有入口。iOS 与 Android 原生请求桥合并同时发出的配置 GET 与朗读初始化 GET；Host lease 退休或设置 PUT 后的读取必须使用新请求。会话语音配置读取失败时，在当前操作仍有效的前提下等待 400ms 重试一次，朗读持续失败沿用原通知。
- 每个 Chat 创建一个 `createNativeSpeech`，全部 assistant 操作条与会话内 Markdown 文件弹层共用，不逐消息读取语音设置。原生 prepare 确认过的朗读设置按 Host lease 留在内存中；之后打开的会话首帧即用它显示朗读入口，自己的 prepare 仍在后台绑定原生 owner 并重新校验，播放会先等 prepare 完成。不允许准备的 owner（远程会话、失效页面）不使用这份设置；Host 发出语音设置变更时清除。独立 Markdown 预览使用随预览释放的 owner。隐藏/后台停止播放，销毁释放 owner，开始听写前先停止朗读。browser 使用系统合成，其他非火山 provider 保留 Host 路由。火山在设备端用一次会话合成全文，原生播放器接收合成完毕的音频，票据控制语速、播放音高和音量。TTS/ICL 2.0 的 364 字幕使用 WebView 同一套 `speech-timeline.ts` 匹配正文，再按原生播放器的媒体位置更新荧光绿高亮和视口。没有可匹配字幕时只播放音频。恢复可从上一次匹配的字幕起点重读余文。手动滚动暂停跟随而保留音频，跟随按钮可恢复。
- 自动朗读复用该 owner；设备偏好与当前运行状态分离，基于实际渲染的 body plan、`messagesResolved`、`historyGeneration` 和单消息 streaming authority 接纳未来完成的回复，不重播加载历史，不用 busy/SSE 状态猜流式。隐藏手动按钮不等于禁止显式开启的自动朗读。`speech.awake` 当前明确返回 unsupported，未更改 UIKit 全局 idle timer，不能宣称已支持常亮。
- 朗读按钮首次点按开始播放，播放或准备音频时点按停止。同一正文存在中断进度时，iOS 和 Android 用按钮上的 `MenuButton` 提供「恢复播放」与「重新播放」。恢复从未读完的段落开头继续，重播从第一段开始。菜单快照失效或正文变更后，旧菜单动作不会启动播放。
- 普通 Chat 不显示 Yuri 品牌头像或署名。模型标题归属整个 turn，不因后续 assistant 的模型/Agent/variant 变化重复显示；用户 shell turn 不画普通模型标题。模型依次取完整 assistant identity、完整 user identity、仅 pending/active 可用的 composer selection、session selection，不拼接两个来源的 provider/model。目录名称（数组或字典）与未知 ID 的人类可读格式复用 Web formatter；variant、Agent 优先级及已挂载 identity 保留同样区分。pending 标题一旦显示，跨 busy/idle 间隙保留，收到 assistant 后移交，不能借当前 composer 覆盖已知历史身份。
- 模型与 Agent 使用独立按钮及原生底部 Sheet；关闭的 picker 不构造目录行。默认 Agent 图像构建期生成，QuickJS 不加载 DiceBear 浏览器依赖树。
- 会话模型浮层沿移动 Web 的供应商导航布局。搜索框固定在两列上方，左侧「全部」回到列表顶部，供应商图标定位到对应分组，右侧滚动更新高亮。搜索时左栏保留顺序并淡化禁用，右侧按匹配度与使用记录排序。分组标题与模型行同属一个 `viewport="parent"` 的 `List`，只挂载视口附近的行并跨分组复用单元，行内状态按 row key 存放。不按供应商拆成多个 `List`，否则滚过的分组会各自保留单元。搜索词变化时重建 `List`，避免沿用旧的阅读位置。
- 供应商侧栏和 PC、WebView 共用 `providerBrand.ts`。编码的 Magpie 供应商 ID 解码后优先匹配实际品牌，无法匹配的 Magpie ID 使用 Magpie 图标，其他未知供应商使用单色 stack。NSH 随包携带 Web 的原始图标副本，由打包测试校验目录与字节一致，Wafer 沿用从 Web SVG 提取的原始 PNG。
- 普通会话进入时预读模型目录和偏好，复用新会话的有界 runtime/目录缓存；已确认的 Agent/模型选择按同一 runtime、目录、会话暂存。冷加载显示转圈，后台刷新保留已有可用目录。半浮层复用当前选择，点选立即收起并更新按钮。会话写入按点选顺序提交，失败恢复上次确认值并重新读取 Host。点选后立即发送的新 steer 等待模型写入确认，queue 仍在消费时继承 Host 选择。
- 两入口 Provider 图标共享 Web `providerBrand.ts` 的 alias/Magpie 候选解析，Native 显式导入同一批 SVG 并按 Web 单色呈现，未知/失败回退 stack。思考强度与移动 WebView 共用 `modelVariantOrder.ts`，已知档位由低到高，定制档位随后保留目录顺序。内联为 Default + 排序后的前七项，更多入口打开同序完整列表；标签共用格式化，搜索修改/清空撤销已展开的 effort。iOS 模型 Sheet 用系统 72%/98% detents，iOS 15 回退系统 medium/large。UIKit 管理 grabber、拖关闭和滚动交接。
- 当前行显示选中的 variant（包括 Default），收藏/最近点击才优先仍有效的 remembered variant；普通 Provider 行不能借用收藏 variant。非当前模型读取本会话 Agent/model 偏好，新会话读取 Host `defaultVariant`。设备内偏好以 Host 为存储域、目录/会话为 MRU（最多 150）、Agent/model 为键，Default 删除该条，不替代 session authority；同域写入串行合并最新存储。普通会话半浮层在 Host 确认模型后后台记录 variant 和最近使用，偏好写入失败独立于模型选择。新会话先保存本地 receipt，再写最近使用，始终不创建远端 session；仍由选择器处理的偏好写入失败只重试偏好。
- Agent 短按循环、长按打开 Sheet，长按松手不再次循环；四个已知 seed 的头像模板只替换当前 Host 的受控调色板。其它 seed 使用从同一共享 renderer 离线打包的真实 artwork，复用 128 项 / 1 MiB 有界缓存；局部 plain-data clone 在构建期绑定，不写全局 shim，也不把未知 seed 替换成其它 Agent。构建与边界见 `AGENT-ARTWORK.md`。
- JetBrains Mono 原始 2.304 字体、OFL 和来源/校验清单位于 `assets/fonts/jetbrains-mono`；构建离线校验后注册 `UIAppFonts`。显式选择 UI/mono 时，独立 NativeFontRegistry 按 Web 全量固定目录、Fontsource 版本与 SHA 读取 Latin normal WOFF2，CoreText 在 process scope 注册；默认 system 不下载，任意 theme family 不构造 URL。Web JetBrains Mono 当前源为 2.211，不能拿内置 2.304 冒充，只有校验过的 app-owned 同 PSName face 可受控替换。全局字体用 NSH 公开 font-sans/font-mono theme token 继承，显式消费者仍读根 projection；失败保 prior 并安全反馈，unsupported 不冒充成功。47 face 的 macOS 注册证据、真实 SDK fixture 构建与 UIKit/真实 CDN 未验边界见 `tests/native-fonts/README.md`。
- Android 的 theme renderer 使用固定字体 catalog 的 sans/mono 角色映射到实际应用的系统字体，避免仅继承主题字体就产生启动警告；用户显式 UI/mono 选择与未知 renderer family 的 unsupported 仍真实保留。这个角色回退不下载字体，不声称注册了原始 Web 字体，也不关闭全局外观错误反馈。Java owner 的默认/重试/Host 更换及异常选择回归见 `android-font-defaults.test.ts`。
- 设备 `editorFontSize`、codeFontSize、fileEditorKeymap 共用 `device-appearance-v1` singleton/串行 lane；旧记录成功读取后缺失 editor 默认为 13、keymap 默认为 default，编辑字号按 Web setter round/clamp 到 9–32pt。Prefs 只本机保存，三字段互保且独立 dirty CAS，不进入 Host PUT/receipt。`native-editor-style` 仅给 Skills instructions/supporting-file 的原 multiline Input 提供原地字号、1.5 倍行高和 canonical mono；只读 TextView 仍消费 code scale。keymap 提供 Default/Vim 两项 Radio 与保存/重开恢复，实际移动 MobileFilesSurface 为只读 preview，桌面 FilesEditor/Vim 不是 mobile 缺口，不新增编辑菜单或 Vim 行为。UIKit 动态选区、焦点和 IME 未验，具体合同见 `tests/appearance-font-consumers-contract.md`。
- Prefs 的 Host ACK 只证明收到响应；必须逐字段核对规范化 GET 并通过原 appearance 应用后才清提交草稿/receipt。缺失或未应用保留 ACK receipt、dirty 和明确反馈，Retry 只 GET，Back 持久 handoff，重开恢复原提交值；未知 receipt 即使 GET 等值也不能解锁。本机三字段不参与 Host 核验，规范化边界与 CAS 合同见 `tests/settings-preferences-gap-contract.md`。
- Prefs 的 ACK appearance 确认使用原 single-flight 的 freshness barrier：先 join 已有 flight，再由原 refresh 读取和应用；等待前后核对同一 scope/generation 与 operation/receipt/journal owner，旧读值的延迟 apply 不能当作新写入的确认。默认 refresh、hold/resume 与样式派生不变；fresh 失败保留 ACK receipt/dirty，仅显式 GET 重试，不重发 PUT。
- Prefs 通过 singleton compatibility adapter 的页面 handle 保存设备 `iosNativeUiEnabled` 与 transport-scoped 品牌；成功缺记录才取 false/Yuri，失败保持 unknown/已知 prior，隐藏或 operation 退役释放 handle，保存按原 edit revision 清理草稿。品牌只接受原生持久 transportID，原 connection.id、授权和 lease 不作分桶，旧桶不迁移。它们独立于 Host PUT/receipt，不启停 NSH 原生界面或添加品牌消费者。terminal/offset/PWA/browser keyboard 为 Host-only，描述明确适用 surface；reportUsage 可保存但 Native 更新上报仍未接通。
- 本机 code/editor/keymap 与 iOS flag 的显示、编辑、Reset 和 Save 不依赖 Host ready/receipt ready。冷 Host GET 失败/receipt 未 ready 只允许独立本机提交，保留原 Host error/ready/busy/journal；未知设备读取不能用默认代替。唯一 save 编排复用原 singleton/串行/CAS，提交本机阶段使用独立 flight 防重复/Back，阶段结束释放，Host pending/unknown 恢复继续归原 operation/receipt。品牌继续要求捕获 transport authority 与原 Host gate。
- Appearance 根直接订阅权威 runtimeScope。无 scope/后台只 pause，不捕获可恢复的 bindRequest(null) reader；同 Host 新 lease 通过 core rebind(false,{scope,readSettings,readThemes}) 原子更换两 reader 并恢复 canonical prior，Host/URL/授权/transport 变化才清 scope。旧 flight、ACK barrier、timer 与事件回调均保持捕获代际/receipt fence；没有新增 store、GET 通道或 polling timer。
- 完整消息时间算法由 `packages/ui/src/lib/time-format-core.ts` 共享；Native 复用根同步的时间偏好，不为每条消息单独读取设置。QuickJS 与 UIKit 的实际格式仍单独验收。
- Projects 会话/项目活动短时间直接消费同一纯模块的 `formatRelativeShort`，与 Web 首页和 MobileSessionsSheet 共用不足七天的 now/m/h/d 及七天起的 Intl 短月份/日；默认 locale/时区与 Web 保持一致，不无限输出 days，也不引入 React runtime。该日期分支的 QuickJS/UIKit 实际呈现仍须验收。
- `transcript-body-model.ts` 将保留 nativeType/clientRole/parentID 的消息适配为纯 `ChatMessageEntry`，直接消费 Web `projectTurnRecords` / `projectTurnActivity`。相邻 assistant steps 不再按模型或恢复中的错误拆行；可见 notice/checkpoint 保留原序并分段，隐藏 synthetic instruction 透明。head/tail 和操作 source 仍是真实消息。原始 content 不改写，Activity 与 inline 的展示位置跟随外部投影；无 raw content 的旧联系人记录才使用旧字段 fallback。
- 整轮 Activity、内部 process/Skill 组和 Thought 分别折叠。所有同 turn 的可见 Activity 分段共用 Chat 所有的显式选择；live 普通 Activity 锁定展开且不画 header/rail。排队 user 不是前轮完成证据，后轮出现 assistant 才可将旧 active turn 结算；step 的 completed 也不是终态。已确认最终正文优先于滞后的 busy，让 footer/TPS/耗时及时出现。只将最后 assistant 的单个 trailing body 留在 Activity 外；结构化 inline 内容不吞入 Activity。`/compact` 隐藏命令 bubble，summary 即使没有工具也由可折叠 Activity 所有。
- 外层 Activity 与 Web 共用 `activityHeaderModel.ts` 的子会话去重，最多显示两个头像，计数包含全部去重身份；增删汇总读取所属分段工具快照。active compaction 保留禁用 header、锁定展开，结算后恢复折叠与耗时；普通 live Activity 仍不画 header。
- OpenCode V2 压缩 checkpoint 沿用共享时间线顺序，在 sorted/live 模式中原位显示独立原生分隔条。摘要默认收起，运行中可点击展开，摘要更新及列表回收保留当前会话的展开选择。无摘要或失败时只显示状态。实时事件通过既有流式缓冲原位更新 checkpoint，终态走既有历史刷新补漏。底部工作提示在会话仍运行时显示压缩中，手动压缩完成和压缩失败时收起，自动压缩完成后恢复工作中。旧版 `/compact` 继续使用 Activity。
- 仅已展开且结算的 Activity 自动读取精简正文，关闭/active 不触发补全。Chat owner 限制两条实际读取、去重并让用户展开/重试优先；失败跨行 remount 保留，不自动重试。隐藏/后台/Host 或 revert 边界使排队和结果失效，原生 HTTP 已发出的读取不宣称物理中止。正文以源对象 CAS 原位替换，不改变顺序/身份/终态；同状态/时钟的后续 slim 页面保留完整 input/output/metadata，变化则重新等待补全。正文 token 与草稿更新不启动全历史补全扫描。
- process/Skill 合并直接复用共享 helpers，Skill 名称优先级、最多三个名称与溢出计数相同。sorted 跨 display-adjacent assistant 合并，live 保留每条消息自己的工具组边界。Thought 的清理、纯文本摘要、自动展开与用户选择使用共享 `reasoningPresentation.ts`；历史默认收起，live 可自动展开，settle 不撤销已有展开，用户选择不被后续 streaming 覆盖；非 streaming 展开正文使用最多 320pt 的局部 Scroll。
- 普通会话按移动 WebView 的排版显示。用户消息行与回复模型头之间保留 28pt（24pt 操作行紧贴气泡下方 0pt，对齐 Web 移动端 `h-9` + `pt-4`，气泡底到模型头共 52pt）；已结算回复到下一条用户消息之间行距 32pt（叠加 `pb-2` 与用户 `pt-2` 共 48pt，对齐 Web `mb-2` + `pb-8` + `pt-2`）。同一轮次内被重启提示（「重启后继续」/ `Continuing after restart`）或自动压缩检查点拆分的相邻行之间由 `nativeSessionRowGap` 保持 0pt 行距，不插入 `pt-2` 或轮次间隔；重启提示行对齐 Web `ChatMessage` + `ResponseStatusRow`（`py-1.5`、`h-5` 14pt `muted-foreground` 图标、`gap-1.5`、20pt 行高，整行高 32pt），与相邻 `py-1` 活动行（24pt 工具芯片或中间说明正文）留 10pt、与相邻末段 Markdown 正文留 6pt。`NativeTurnHeader` 自带与 Web `MessageHeader` 一致的 `mb-1.5`（6pt）：模型头到首个工具/process/Skill/Thought 标题外层留 6pt（到 24pt 标题行 10pt、到 20pt 文字行框 12pt），模型头到首段 Markdown 再叠加 `pt-1.5` 共留 12pt。工具、process/Skill 和 Thought 标题使用 20pt 行框、上下各 2pt 内边距，外层上下各留 4pt，连续标题间距为 8pt。展开后的工具子行也保持 8pt 间距。多行工具按内容增高。
- 会话触感使用 `nsh/mobile` 的单次 selection 脉冲。发送、停止、顶栏菜单、模型选择、工具与 Thought 等在启用按钮完成点击时触发。当前会话的实时流就绪后，首段非空 Thought 和新工具各触发一次，正文流式更新最多每 750ms 触发一次，自动反馈与前次脉冲至少相隔 60ms。回放、历史读取、后台和被半浮层覆盖的会话保持静默。触感消费已有事件与按钮回调，无额外订阅、计时器或输入处理。
- Host 的 `chatRenderMode`、`activityRenderMode`、`showReasoningTraces` 随根 appearance 快照下发，不逐行读取、不回写默认值。首个成功空配置的默认值分别为 sorted、collapsed、true。`NativeComposerSelection.onSelection` 只发布它已经读取的 selection authority，供标题 fallback 使用，不新增每行或输入时请求。
- 正文与工具输入输出使用 appearance role/code 样式。正文 `TextView` 保留 selectable、links 和 code-copy。Shell 折叠行显示命令、耗时和展开箭头，命令首行去掉尾随续行符 `\`。展开或检视时复用 `shellOutputModel.ts` 解析输出，保留左轴竖线和原生文字选择。短单行命令只在行首显示，正文最多预览 4 行，扁平 JSON 使用语义色呈现 `key=value`。非零退出码、非扁平输出摘要和行数提示位于展开区，完整内容从同一区域打开 `NativeSheet` 检视面板。命令块、预览和事件行用主题底色区分，状态色和语法色取自当前外观。Web 和 NSH 共用 JSONL 事件摘要逻辑，匹配事件名的嵌套载荷可显示状态和工具名等字段。检视面板在页面失活时关闭，关闭时不渲染输出正文，支持 JSON 字段、树、原文、事件流、实时搜索及日志错误筛选。原始正文完整保留。尚未验证跨不同 content part 连选。
- Shell 检视面板的操作集中在一个固定顶栏。复制输出可直接点按，视图切换、错误筛选、清除搜索和复制命令从顶栏菜单进入。搜索和命令、输出一起滚动，字段值用原生文字选择复制。日志和原文按面板宽度自动折行。原文用 `TextView` 以代码块呈现，JSON 自带语法着色，复制输出使用清理退出码尾标后的原始正文。
- 点击 `Load Skill` 组里的单条已完成调用时，优先用该次工具输出打开只读 Markdown 半浮层，支持只有 `id` 的调用。预览剥掉外层 `skill_content` 标签，保留当次正文。有文件路径但无正文时沿用原文件预览。
- `NativeMessageText` 对有引用的用户正文调用 NSH 原生 Markdown parser，在 prose/强调节点中装配 inline custom views，code/link/image 原样保留；无引用时走原始 native Markdown 快路径。canonical `[skill:…]`、`[command:…]`、图片/附件 citation、路径、agent 与 session token 共用 Web `lib/messages/references` 的纯 detector 与统一图标/配色（`book-open` / `command` / `chat-thread` / `ai-agent` / `file` / `folder` / `file-image` / `attachment-2`；Skill 色/主题强调色）。`@agent` 芯片在已发消息气泡、排队预览、Prompt 导航器与原生 Composer（`yuri.composer.inlineChips`）中优先以圆角全彩 Agent 头像替代单色 `ai-agent` 图标（文字仍保持主题强调色，未命中或无效键回退至 `ai-agent`）：桌面 Composer 通过短 `avatarKey` 与引用稳定的 `avatars` prop 仅在新增/变更 `(seed, bg)` 时经 `nsh_core::svg` 一次性光栅化并写入有界 LRU（64 项 / 2 MiB）；iOS/Android Composer 由 `avatarKey` 结合预烘焙透明内置面部 PNG 与本地圆角底色合成并写入有界位图缓存，日常按键零跨桥图像传输。整块引用采用 NSH 原生 `verticalAlign: baseline` 与周围正文基线对齐，内部图标与标签按当前段落字号/行高居中对齐，并附带 `copyText` 供原生选区复制；未收到 Host 外观时取共享默认主题，不用 NSH 中性按钮色或普通文字色回退。点击 skill 复用已有 Skills entity 设置页。解析只跟随本条正文/引用上下文，不读取目录或响应 composer keystroke。编辑/撤回恢复支持折叠 `/private/var` 别名、`/api/fs/serve?path=` 与 `yuri-prompt-attachments/` 临时哈希路径图片 citation 回对应附件短名 chip；跨对话框全选/选区复制粘贴（含菜单复制与已发消息复制按钮）经内存有界 `composer-clipboard.ts`（最多 12 个草稿快照）还原 `@agent`/`@session`/`@skill`/`@file`/`@directory`、附件 citation 及同名冲突重命名。
- 流式正文淡入（`stream-text-fade.ts`）对齐 Electron `MotionStreamText`：对处于 live streaming 的 Assistant 正文（会话与助理联系人）、Reasoning 推理正文与进行中的 Compaction 摘要，按 4-grapheme 分组对**新追加后缀**执行 160ms `easeOut`（`cubic-bezier(0, 0, 0.58, 1)`）与每组 8ms（上限 80ms）交错淡入，活跃尾部上限 24 组，超额 burst 立即压实。Markdown 路径通过 `TextViewDocument` 的 `Inline::TextStyle`（`#rrggbbaa`）命中 NSH 引擎 `same_but_colors` + `recolored_ranges` 零重排快路径，保留原生折行、字距、链接色与选区，未触及的历史 block 保持原引用；桌面联系人短纯文本气泡通过 `AssistantTextBubble` 的嵌套 `<Text>` span 复用同一纯模型。历史消息、已结算 part、初始已挂载文本、超过 80 block 的超长文档、`sorted` 模式下折叠活动区、`reduceMotion()`、切入后台或卸载时立即结算并取消 `requestAnimationFrame`，淡入完成后自动切回原始 `markdown` 快路径且无后台空转。
- `NativeAttachmentCard` 同时用于 Chat/新会话输入附件、消息 file part 和 Markdown 图片；file URL/同 Host fs-serve URL/相对路径通过原 `resources.read`，contact 始终携带原始 descriptor/generation，不把 opaque ID 变成路径。`messagesFrom` 将 contact 页的已知 generation 补给未携带 generation 的历史文件，不覆盖 descriptor 自带 generation。公开 HTTPS 图片由原生 Image 管线直接读取。NSH 网络能力只授予 HTTPS GET，图片请求不注入 Host 凭据。附件读取共用单并发队列，源/Host/页面退役取消或丢弃旧完成并释放原件 lease；失败显示明确重试，不作为空成功。缩略图与放大原件分工，原件只在原生 lease 组件内解码，完整图片 bytes/本机路径不跨 JS。
- Attachment 的 native authority key 随 `RuntimeScope` 重建叶子 owner，同 Host 重新授权也不继承旧 lease/flight；文本编辑不改变该 key，不重建图片或触发读取。`attachment-card-owner.test.ts` 覆盖旧源延迟返回的 lease 释放和新源采用，真实 `message-media-native.test.ts` 覆盖 skill/file/image 链路、slim 单次补全及 authority 更新后的预览重开。
- 消息图片始终160pt高、composer缩略图64pt高；加载、失败和晚到像素 metadata 不改变高度，正文图片以 contain 显示。左对齐的消息大图在拿到尺寸后将 frame 宽度收到图片比例（不超过可用宽度）并去掉底色；尺寸未知或解码失败时仍用整宽底板。`slim` 文件由原 Chat 两并发 exact-fill owner 补全，不新增读取通道，失败保留显式重试；折叠用户长正文仍隐藏附件。Code selection 的 synthetic file part 沿用 Web 规则隐藏，避免重复附件。Files 图片也使用相同预览；资源页退役等待该 Dialog 实际关闭后才释放原件，HTML/SVG/视频等既有 owner 保持独立。
- Bot 和普通会话正文、Thought 的 Markdown 图片走同一个原生附件 owner。带空格或转义的 Host 文件路径归一化后经原 `resources.read` 读取。同 Host 的 fs-serve URL 只采纳文件路径，授权由当前 native lease 提供。消息图片在补全、资源读取和位图解码期间，在固定底板内显示与移动 Web 相同的点阵与双高光周期。图片就绪或失败时移除动画，读取失败继续显示重试。减少动态效果时显示静态点阵，应用进入后台时暂停。全屏原图解码期间继续显示同一 lease 已验证的缩略图，解码完成再换原图。消息位图与移动 Web 一样左对齐 contain，全屏转场从实际可见位图起落。
- 正文 Markdown 链接保留下划线，文字采用当前主题的 Markdown 链接色。普通会话、Bot 和问一嘴点击 Host 文件链接进入现有文件预览，复用 Web 的行号解析。公开图片直链进入原生全屏预览，普通外链交给系统打开。Hub 远端会话仍受远端消息的媒体权限约束。
- Markdown 表格通过 `transcript-body-markdown.ts` 配置原生 `TextView`。回复与思考正文沿用 WebView 默认 Markstream 的透明底、横向分隔线和半粗表头。普通会话用户正文、工具与文件预览使用移动 Web Markdown 的主题底色、12pt 圆角和 8×12pt 单元格内边距。宽列在表格内部横向滚动，列宽与长单元格换行仍由 NSH 原生布局决定。
- Mermaid 围栏由 NSH `TextView` 扩展渲染。Web 和 NSH 复用 Pele 的布局和主题映射，NSH 将主题色写入 SVG 后交给原生 `Image`，点击走原生全屏、缩放和平移。无效围栏保留可选中、复制的源码。相同主题、日期和源码复用有界布局结果，普通 Markdown 不执行 Mermaid 布局。
- `resources.read` 的 raster 可选尺寸 metadata 只用于预布局；全屏原件通过 `ResourceRasterImage` 在原生层读取，单边4096px、总像素800万的预算随 EXIF 方向采样，旧 decode completion、后台/Host 切换和原 lease 退休都不能继续绘制。公开组件合同与平台证据见 `RESOURCE-RASTER-CONTRACT.md`。
- 工具 artwork/13–14pt 尺寸复用共享 `toolIconModel.ts`；16pt leading slot 内的 active 状态使用 12pt 九点波纹（与 Web 相同的 2400ms/delay），后台/失效/减弱动画停止原生 motion。只有 active Shell 维护耗时计时器，其它工具不显示计时器或重复 Running/Completed 标签。工具 title/description/icon 色由根 appearance 快照按 Web `cssGenerator` 的颜色混合规则解析，保存在 JS-only `toolTokens`，不扩张 Swift cssVars 白名单。单文件工具行仍是一行截断的相对路径和右侧合计。多文件 apply_patch 与 Web 一样可换行显示每个 basename 及其自身增减，同路径合并计数；不拼接完整路径，也不另显示合计。该行没有现成文件类型图标组件，不自建扩展名映射。导航仍使用完整历史路径。
- `text-motion.tsx` 统一拥有原生文字动效：扫光以 `ShaderEffect` 读取原 Text 的 glyph alpha，对齐 Web 的 220% 渐变宽度、38%/50%/62% 高光位置和 1700ms linear 周期，不再用整段 opacity 呼吸替代。只在 active/current/前台且非 reduceMotion 时绑定 shader source，文字/主题更新不重启动画；NSH 0.4 无 GPU 的平台回退仍为原 Text，不宣称该设备有扫光。该版本 shader 有离屏绘制和帧回读成本，多 active 标签的帧耗时/耗电仍需设备测量。
- Shell 耗时直接以带 `tabular-nums`、`flexShrink: 0` 的静态 `Text` 渲染（无滚动/位移动效），不改变 `nativeToolDuration` 的格式和原有唯一计时器。
- 工具组摘要使用 `NativeFlipUpText`：播放期间固定两层文字，至多保留一个最新待播值，结束后继续；不因高频更新反复打断。active/current/生命周期或 reduceMotion 关闭时，即使文字相同也撤销旧完成回调并立即落定。`text-motion-model.test.ts` 和生产 `text-motion-native.test.ts` 覆盖时长常量、高频合并与中途关闭；后者默认为 headless，`NSH_TEXT_MOTION_IOS=1` 启用 UIKit 截帧，不能以 headless 通过宣称 GPU 或真机帧率已验收。
- 本轮动效证据：72 项聚焦回归与 `nsh:check` 通过，Android 三 ABI APK 构建成功；UIKit 生产组件 fixture 已验证浅/深色显示、扫光分时像素变化、9.9s→10.0s 的翻动中间态、跨分钟、缩位及高频最终值。分时截图位于 `.nsh/text-motion-*.png`，测例用延迟更新绕开原生测试 `press` 默认等待有限动画结束的行为。未连接 Android 设备，未验证其 GPU 实际扫光及帧率；未做多标签并发功耗/性能测量。`dead-code` 已检查，新 fixture 是 CLI 字符串入口，静态分析仍将其列为 unused。
- 用户长正文仅在 `collapsibleUserMessages === true` 时按当前 appearance 的 10 倍 lineHeight 作 viewport 裁剪；内部 TextView 仍持有完整 source，以自然高度判断溢出，不按字符数删截。溢出时隐藏同消息附件；展开恢复附件并提供右上收起。展开、测量和附件隐藏按当前 row/part 身份隔离，替换 part 不继承旧 clamp。生产消费根加载的设备 Chat 偏好；偏好未知时显式传 null，不回退 Host appearance，也不逐消息发请求。真实 UIKit 动态折叠与阅读位置仍需单独验收。
- NSH 0.4 的 `TextViewStyles` 没有 `document/listIndent` 字段；`transcript-body-markdown.ts` 使用支持的 list parts：有序/无序 gutter 19/18pt、item inset 1pt、marker intrinsic width、6pt gap 和 `.72em` 字号，不给整个正文补 inset，不改源编号。TextView 的 item 行内置逻辑 `paddingStart`（1.4em = 21pt）、marker 内置 `paddingEnd` 6pt，物理 `paddingLeft/paddingRight` 覆盖不了它们，所以 item inset 必须写 `listItem.paddingStart`、marker 间距写 `listMarker.paddingEnd`，否则缩进会叠成约 39pt、标记离文字约 12pt。模拟器实测与 WebView CSS 在 Chrome 中的渲染一致：内容起点 19/20pt，每级嵌套 +19/20pt，圆点中心距内容约 9pt。标记颜色与 WebView `li::marker` 一致，由 `NativeMessageText` 统一设为实色 `primary.base`，不用主题里带透明度的 `listMarker`。SF 的 `•` 比 Chrome 的 disc 小很多，所以标记字号不写在 `listMarker` 上，而是写在列表层：无序 1.3em、有序 0.8em，由 `listItemContent` 恢复正文字号。实测圆点约 3pt、`1.` 约 8pt 宽，Web 分别约 3.3pt 和 7.7pt。任务框是 `listMarker` 之后的空 view，`taskMarker` 必须还原 15pt 宽度，否则会被 `max-content` 压成竖线。headless mount-frame 回归及 UIKit 确认 9–16 编号完整；marker tint、字重和精确密度仍待同状态对帧。

## Chat 浮层、历史锚点与发送反馈

- iOS `NativeSheet` 在 `Dialog` 开始呈现前传入停靠档位、初始档位和手柄，让 UIKit 从目标高度直接滑入，保留原生展开和下滑关闭。呈现后的档位更新与 iOS 26.1 起匹配 Dialog 背景的纯色材质由 Swift registration 处理。
- Android `NativeSheet` 有动效时在原生内容首次布局后的下一帧显示整个面板，底色、手柄、正文和固定操作栏一起跟随原生位移。测量视图不占布局空间，内容卸载时取消未执行的帧回调并重置。减少动态效果时立即显示，打开与关闭回调仍由原生 Sheet 发出。固定高度的全屏和高位面板声明 detents，短表单仍允许原生测高。
- 移动端 `NativeSelect` 的搜索候选随面板进入和退出，点击与键盘导航在呈现完成后启用。Android 日期仍由 SDK DatePicker 呈现。
- PC 桌面端所有 Liquid Glass 弹层（`Popover` / `Select` / `NativeSelect` / `HoverCard` 等）统一复用 `desktop-theme.ts` 的纯合成层 `opacity` 过渡原语（`DESKTOP_GLASS_POPOVER_TRANSITION`、`DESKTOP_GLASS_POPOVER_FADE_CLASS`、`DESKTOP_GLASS_POPOVER_FADE_STYLE`），禁止在 `NSGlassEffectView` 表面叠加 `scale-*` / `translate-*` / `transform` 过渡动画（避免 macOS 26 逐帧重排与玻璃重绘掉帧），由 `desktop-glass-popover-perf.test.ts` 持续静态守护。`NativeSelect` 与 `ChatModels` 列表均需配置准确 `estimatedItemSize` 并使用 $O(1)$ 索引与窄信号订阅；`createNewSessionCatalog` 在后台刷新内容无变化时保持引用稳定以防动画期无效重算。
- Android 底部 `NativeSheet` 默认绘制 44×6 dp 的圆角拖拽条，并统一应用 28dp 顶角圆角（不使用 `borderCurve: 'continuous'` 与模糊 `boxShadow`）、克制的 0.5dp 顶部描边和深浅色半透明暗色遮罩，屏蔽调用方残余圆角与浅色遮罩类名，由 NSH 处理下滑关闭和多档停靠；多档（如 72%↔98%）低档底部遮挡由 Android SDK `ScrollBox` 原生 `sheetPadding`（`clipToPadding(false)`，仅扩展可滚底距而不裁短视口，落位防抖或触碰滚动时同步，98% 归零）消化，开屏、拖动与弹簧全程零重排且不露底部空白带；同时 `ModalHost` 弹出时收起宿主键盘且 `NshView` 在 Modal 显示期间仅上报 Modal 自身 IME，避免宿主键盘退场残留高度把 72% 面板先拉至 98% 再缩回。调用方可以保留内容所需的高度和显式的关闭保护。`NativeSelect` 的普通选择和定制搜索、连接页选项与语音识别测试均使用该容器。连接历史在选项 Sheet 完成关闭后进入。
- 半浮层的滚动视口延伸到面板底边或固定操作栏。滚动列表在内容末尾预留底部安全区，固定按钮和输入由所在操作栏避让。iOS `NativeSheet` 由 Dialog 根处理键盘避让。系统手势由 UIKit 或 NSH 停靠，自定义手柄松手时停在有效档位或关闭，取消时恢复拖动前的档位。
- iOS 的 `NativeSheet` 以公开 `Dialog presentation="pageSheet"` 呈现，registration 只通过自身 responder ancestry 配置确切 controller。`isModalInPresentation` 与 delegate 在 UIKit 执行 pending 关闭保护。每代 root 一直保留到真实 dismiss completion，关闭中重开必须排队，迟到 generation 不得释放新代。系统容器不再采用旧 `popupStyle` 的固定高度、键盘 margin 或圆角；内容装饰仍保留。`AlertDialog` 继续使用系统 Alert/ActionSheet；`@`/`/`、Tasks/Changes summary 等锚定内容仍为 Overlay，不宣称已迁移成系统菜单。
- 新会话使用一个系统 `NativeSheet`，业务 intent owner 保留 Agent、模型、项目及分支选择的退出期内容与 active fence。`NewSessionPickerOwners` 给模型／Agent、预设、目录及项目／分支搜索绑定真实原生输入的辅助功能标识。模型导航、搜索、收藏、最近和推理档位由 `ChatModels` 与普通会话共用，新会话的选择落在本地 receipt。系统 Select 保留搜索、分组、清除和自绘行；仅真实呈现完成后接纳键盘/点击，支持上下、首尾、翻页、Enter/Space、typeahead 和 Escape，IME composition 时释放导航绑定。
- 新会话的项目与分支选择使用模型搜索的半浮层档位、搜索框与卡片间距。项目按名称和路径匹配，分支复用 Web 的本地／远端评分与 Host 最近使用时间。分支标签读取当前目录，弹层打开才读取项目根的候选、工作树及远端名称，按 Host 代际、目录与资源复用。当前分支直接关闭选择器，已有工作树直接选择目录，其余分支进入二级操作页。Host 声明 `supportsCreateWithoutCheckout` 后启用新建分支。新建分支复用 Web 的命名规则，多远端先选择上游，创建请求传 `checkout: false`，之后用户决定检出到当前目录或创建工作树。底部独立的创建工作树入口使用项目页的 `NativeWorktreeFields` 与同一套校验。目录切换在 Sheet 实际关闭后保存旧目录草稿，并恢复目标目录的草稿。
- `chat-chrome.ts` 复用 Web `mobileComposerSwap.ts` 的底部距离与回位规则。滚动事件 O(1)，重复帧不发布。向历史滚动时会话顶栏和底部附属区一起淡出，返回最新端恢复。预览和完整编辑器使用相同水平边距，点预览聚焦同一原生 Input，失焦后恢复预览。手势向历史移动达到阈值时主动结束输入焦点。键盘退场、调整高度和编辑器工具可暂时保留完整编辑器。顶部拖柄叠放在原有输入框内边距区域。正向 List 通过 footer 保留底部实测占位，滚动收起附属区仅改透明度和交互，返回最新仍通过唯一 List ref 的 `scrollToEnd`。
- 会话输入框聚焦或有正文时，拖拽条显示在输入卡片顶部居中，位于附件预览、引用和正文上方。拖拽条以半透明的主题前景色绘制。iOS 的触区为 128×32pt，卡片始终在顶部为触区留位，显隐不改变输入区高度或消息列表占位。有正文时，拖动编辑区会跟随手势，松手复用 WebView 的高度吸附规则，在常规高度和 Header 下方的全屏高度之间切换。两档沿用同一个原生 Input，底部为键盘或安全区留位，保留附件和输入工具栏。引用装饰桥与 Input 直接挂在同一编辑容器下，原生桥按同层视图绑定。拖动和全屏时，消息列表保留常规输入区占位，`@`／`/` 候选锚定工具栏。正文清空时恢复常规高度，聚焦期间保留拖拽条。Changes 靠左显示，队列单独在下方占一行。
- Composer Changes 用锚定 summary 的原生 `Overlay`，不参与 transcript/composer 的父布局。文件行只在展开时构建；刷新失败保留快照和浮层内重试，已有快照时关闭不另插错误行改变视口。外点和取消均关闭；具体 diff 继续交给独立 `NativeChangesSheet`，不能把尚未打开的共享 Sheet 初始化当作取消 workspace 初始读取。
- `history-rows.ts` 为每个 Chat 持有有界的上一轮投影，`nativeBodyRows` 跨更早页扩展 assistant run 时保留已挂载 key，head/tail 仍是真实消息；未变行复用引用，权威边界拆行不得产生重复 key。HTTP no-op 也保留数组/记录引用。倒序 List 的 footer 保留旧历史边缘的测量位置，加载提示独立于列表布局，失败继续走聊天通知。`history-scroll.ts` 在向旧端滚动进入顶部 24pt 内时才允许加载。尚无滚动空间时，需要明确向旧端拉动，使用原生回弹位移或松手时的原生边缘确认。`history-reading-hold.ts` 在提交前静止时记录行 key 和行内偏移。在旧端等待分页时，旧页与行定位一起交给原生 List，由原生 List 在测量过程中跟随该行。这也覆盖两端偏移相同的短列表。读者已离开旧端时沿用原生锚点和漂移复核。捕获或验证期间有新手势时撤销原定位。原生 `onLoadMoreAtStart` 可以在读者离开最新端时触发，连续且实时的窗口继续由事件流更新，有缺口或会话流离线时可重读最新页。
- `history-list.ts` 将倒序键序列和行内容分别发布。流式内容替换保留同一键数组，只通知引用改变的行。虚拟单元格按当前键订阅，回收时解绑，重新挂载时读取当前快照。只有键顺序或成员变化才刷新位置索引和 List 数据。会话标题、结束操作和 Changes 的显示条件按已挂载行计算，只有最新轮读取会话运行状态。
- 会话旧历史分页在读者抵达旧端边缘时，于顶栏和安全区下方固定显示加载环与「加载更多…」，直至旧页提交或请求失败。提示不跟随回弹、不拦截触摸，也不改变倒序 List 的视口或 footer 测量。减少动态效果时显示静态加载环，辅助功能仍可读加载状态。旧页加载不触发触觉反馈。
- 当前会话采纳的实时正文增量在 iOS 使用与 WebView 相同的轻触反馈，沿用至少 20ms 的间隔。可见思考段和工具段只在首次出现时触发。反馈限于前台当前会话，历史加载及断线回放不触发。Android 正文反馈间隔为 750ms。
- 首批消息与游标确认后就启动自动补页。队列、运行状态、权限和表单可独立完成，分页仍走原手势静止后发布及同一游标串行规则。若读者在短列表上向旧端拉动时自动补页已经在途，该手势为在途页保留阅读锚点。被动轮询可在同一操作 lease 下复用 10 秒内确认的历史元数据，断流、revert、显式刷新和历史写操作继续读 Host。
- 普通会话打开后，若历史窗口尚无真实用户消息，沿现有分页通道串行补页，直到找到用户消息或到达历史起点。shell、系统和 synthetic 消息不算真实用户消息。首屏补齐期间，已有正文保持可读，导航栏下的加载环跨请求等待和前插等待连续显示；失败结束加载并保留已读窗口，可重试当前游标。旧页响应在手势或惯性滚动结束后才发布，定位通过原生 List 的行锚点提交。出现过旧历史入口的普通会话在耗尽后仍保留其 28pt 占位。搜索受当前页面、Host 和历史代际约束，不写滚动位置。回复状态保留移动 Web `MorphOrb` 的 12pt 八点图形，工具行继续使用九点波纹。
- 会话底部状态复用移动 Web 的活动文案判定。仅当前回合最近的助手消息及实时执行状态决定思考、工具、撰写与通用提示，重试、权限或压缩按现有权威状态覆盖。状态停留时文字与八点图标保持静止。换字时文字与回合计时同组，250ms 淡出后替换为最新文案，再用 350ms 淡入。计时沿用回合的用户消息时间，Host 确认后以同 ID 回显为准，手动压缩使用检查点时间。更新数字时保持文字组静止。具体状态至少保留 1200ms 才能被通用提示覆盖，步骤间短暂空闲保留 600ms，确认终态后立即移除。减少动态效果时即时换字。
- NSH 0.8.0 的生产 transcript 按稳定行键复用单元格。`List.each` 接收 `historyList.keys()` 返回的 primitive ID，`keyExtractor` 也返回同一个 ID，cell 通过 `historyList.observe(key)` 读取最新分组投影，单元格内不包裹按 key 销毁重建的 `<Each>` 以保持原生 cell 复用；`transcript-body.tsx` / `transcript-tools.tsx` / `session-reply-motion.tsx` / `transcript-changes.tsx` 按 `rowKey` 响应式重置行内状态、延迟滚动中的 `loadTurnChanges` 并惰性注册 `SessionReplyMotion` 与 `onLayout` 门控。`<List testID="transcript">` 声明 `estimatedItemSize={140}` 与 `scrollEventThrottle={100}`，配合 Android SDK `ScrollBox`/`nsh-engine`/`list.rs` 补丁抑制长对话向上惯性滚动（fling）掉帧。Host 回显和跨页扩展可以替换 row 对象或 head，稳定键让原生 List 无需更新该条目的身份，阅读锚点和行内状态继续复用。删除或回收期间的暂时缺失由 cell 内 `If` 处理。全仓生产 `<List>` 由 `list-perf-guard.test.ts` 静态守卫，禁止在 cell 渲染回调内使用单元素 `<Each of={[...]}>` 破坏复用，并要求所有带 `onScroll` 的 `<List>` 显式声明 `scrollEventThrottle`。
- 发送与停止复用手机端单一 32pt 触区：可发送时为 24pt foreground 实底圆盘，background 箭头占 56%。已经显示乐观气泡的提交由 AI 状态行提示，发送按钮保持防重入；尚未显示气泡的提交保留圆盘及 50% 加载图标。可停止且草稿/附件为空时同位置改为实底圆盘与 38% 实心圆角方块；有跟进内容时恢复发送。空白且空闲时显示 16pt 禁用 ghost 纸飞机。
- 普通会话和 Bot 共用原生发送过渡。两边都保留输入框焦点和已有键盘，输入法候选确认后才接纳发送。点击发送时同步捕获本次草稿及其引用、附件和修订号，原生编辑器立即切到下一条空草稿。已提交文字由编辑器下方的临时文字层显示，首个新编辑立即撤下文字层，Host 确认也只清理原修订号的草稿。单次发送失败时，仍未编辑的草稿恢复为可编辑状态。临时行用同一消息 ID 原位接收 Host 正文。文字使用原生位移在 230ms 内送到原位，折叠预览与展开按钮参与同一次布局。Android Bot 的发出气泡在轮廓图片解码完成前保留实底。带附件时，iOS 和 Android 在原生侧对整行捕获一次位图，限制为约 200 万像素，交接或取消时释放。飞行期间显示这张快照，真实行仍可接收 Host 更新。捕获不可用时，由真实行执行同一段位移。
- `send-flight-plan.ts` 计算占位差和顶栏、List、输入栏之间的可飞行范围：目标落点仍约束在对话可视区内，纯文本气泡允许从输入框真实坐标起飞并兜底不越过键盘顶边，媒体行继续约束在输入栏上沿之内。贴底发送先保留输入栏占位，提交行高后同时重测目标行与 List，再按最新 Composer 高度计算位移。媒体行只使用发送位移，过渡期间暂停该行的回复布局位移，附件落地高度差的补偿由前序行承担。无法放入可用区域、附件无法向上移动，或初次测量及子布局超过 150ms 时，真实行直接以自然高度显示。进入捕获阶段后重新计时，90ms 无回执即尝试真实行飞行，150ms 内仍无法起飞则自然揭示。文字层随原生行布局回执撤下，已实测在视口内起飞时首帧确认即撤下，自然揭示且跟随最新消息时等待行尾进入视口并跨过一帧。自然揭示后的兜底上限为跟随列表 240ms、其余 48ms。行注册以消息 ID 为准，同 ID 的 Host 回显复用已测得的同一 part 布局或快照。拖动历史、离开页面、视口尺寸变化、开启减少动态效果或送达失败会结束过渡。首个回复或活动状态接手后切换状态文案，确认终态立即移除。普通会话的用户消息从乐观提交起渲染 footer 占位（透明、不可点、对辅助功能隐藏），Host 回显后才可用，回显不改变行高。临时发送状态只参与展示，不参与队列或历史写入。
- 纯文本气泡的水平起点对齐编辑器中心，在 List 的真实消息行上使用原生平移，起步放慢，随后加速并减速落位。
- 已接纳的直发 prompt 在发送准备阶段就用同一个输入 ID 放入临时行、启动过渡，并在本轮模型头下显示「正在发送消息」。普通直发只等待一次写前回执即可发出请求，服务端接纳 prompt 时处理其暂存撤回。客户端已知的暂存撤回或待修复历史仍走原有核验、提交和修复。失败时移除临时行并恢复尚未改写的草稿。需上传的本地附件在 Host URI 就绪后进入同一过渡。位移动画在 230ms 内落地，完成回调缺失时在起飞后 380ms 执行落地。若媒体快照和真实行的行高不同，前序行用 70ms 消化占位差，300ms 是这一阶段的清理上限。普通会话确认发送后，临时行最多再等 3500ms 供 Host 历史回显接手。
- 普通会话点击发送排队消息时，立即清出显示中的草稿，并在队列用同一个消息 ID 呈现单行预览和「正在入队…」。本地临时行独立于权威 inbox，持久化、附件准备和 Host 请求在显示后继续，Host 确认时原位接管。失败撤下临时行，原草稿在未被改写时恢复显示，排队预览的截断不改动发送正文。自动送达或主动引导都等 Host 的送达事件或同 ID 的用户消息确认。跟随最新端时，短暂保留来源行，下一帧使用当前原生引用测量，随后从可见队列预览飞入真实消息。队列状态已同步移除，暂留行不响应操作。离底阅读、来源被裁切、其他发送过渡已占用时沿用静态呈现。队列滚动区域使用 `keyboardShouldPersistTaps="always"`。
- 桌面端运行中按 `⌘+Enter` 对齐 Web：不看跟进偏好，先以 queue 接纳，Host 确认后引导同一条 inbox 项；压缩期间只排队。斜杠命令与 Goal 没有可提升的 inbox 项，直接按 steer 发送。空闲时与普通发送一致。
- 新会话首条普通 prompt（含纯附件）在提交时以持久输入 ID 显示气泡、位移和发送状态，随后保存回执并创建会话。源页面保留预览直至交接，目标页首屏用同一 ID 接续气泡，Host 回显原位接管。暂存图片沿用本机附件预览，上传得到的 Host URI 到发送阶段再接手。创建失败时撤下气泡并恢复原草稿和既有核对入口。源编辑器已聚焦且软键盘可见时，iOS 和 Android 由窗口在路由替换期间暂存焦点，目标编辑器就绪后接管。交接在失焦、取消或超时后清理。无法建立原生交接时沿用原焦点恢复。仅核对未知结果或恢复旧历史时沿用权威呈现。
- 贴底时，`session-reply-motion.tsx` 以最终宽度测量正文与间距，一次提交完整布局，并同时抵消它带来的纵向位移。每行持有一个挂载期内稳定的原生平移量，后续布局变化叠加偏移，沿保留速度的弹簧接续。待回复时，模型头和状态由 List header 一起占位，发送飞行结束后显示。首段回复承接同一占位，状态与正文在同一行盒中按自然流排版并同步位移，状态文案仍由会话页持有。待回复模型头到状态行留 8pt（`mb-1.5` + 状态行 `pt-0.5`，对齐 Web `MessageHeader mb-1.5` 与 `StatusRow` 实测的 8px）；末段 Markdown 或末个收起的工具标题到状态行留 6pt。默认字号下，单行状态与单行完成操作栏的占位均为 38pt（含相邻留白），状态结算时正文留在原位。重试长文、展开工具内容和变更卡片按实际内容占位。倒序 List 继续管理实际滚动，手势开始、离开页面或减少动态效果时复位为自然布局。
- `history-layout.test.ts` 必须显式 `NSH_HISTORY_IOS=1` 在 UIKit 运行：真实拖动触发第一页，确认响应到达后仍保持旧行，松手后再插入。连续采用八页，每页测量 30 次阅读行位置，限制 1.1pt。NSH 0.4 headless `measure()` 与 UIKit 倒序补偿几何不同，不能拿 headless 的该测量代替设备结果。此 fixture 使用变高文本行和生产投影/意图模块，真实 Host 全量 Markdown 与晚到图片需另行验收。
- 同文件的 `history-grouped-layout-fixture.tsx` 专门覆盖八页共同扩展同一 assistant 分组及行内阅读标记；不能只用交替 user/assistant 的独立行替代。生产接线由 `history-rows.test.ts` 约束 primitive ID 与最新投影读取，证据与未验项见 `HISTORY-RESET-VALIDATION.md`。该合成 UIKit 场景仍不等于真实 Host 的复杂 Activity、图片、软键盘及逐帧验收。
- 独立 `history-uikit-fixture.tsx` 无连接/Keychain/业务桥。录像逐帧结果见 `HISTORY-VIDEO-VALIDATION.md`；合成数据通过不代替生产 Host。搜索结果携带 exact messageID 到 Chat，`history-focus` 串行读取 opaque 页并对所属真实 row 发一次 List 命令；失败显式重试、回退隐藏和 exhausted-not-found 分离，不能跳 tail 假装找到。超高 grouped row 内部精确文字落点仍需 UIKit 验证。
- workspace、项目入口与历史工具 diff 共用 `NativeChangesSheet`，不再保留项目专用 Markdown diff 页面。历史 source 带所属 session/message 与工具快照，绝不改读当前 Git；打开安全资源预览前关闭 Sheet，targetLine 使用原生源码行 List。暂存/还原/提交等写动作只在用户明确选择和确认后执行。
- Changes reader 在拆分补丁或挂载原生差异视图之前限制单个文件的正文。文本每次最多 512 Ki UTF-16 码元、16,000 行、单行 16 Ki 码元。历史图片缩略图沿用总长度限制。已知超限的内嵌补丁立即返回该文件的提示，用户可以返回列表、打开其他文件或进入已有的文件预览入口。
- Changes 的高度、面板底色和下滑关闭由原生 Sheet 管理，只有一个最大档位。历史文件列表突出文件名，目录单独显示，增删行数固定在右侧。Changes 文件行、会话文件引用、工具文件行、附件和资源浏览器共用 `NativeFileTypeIcon`。图标由 Web 的 `fileTypeIconResolution.ts` 按当前深浅色解析，`bun run icons:sprite` 从同一批 SVG 生成原生素材。原生编码按图标 ID 复用。
- 普通会话的 Changes 卡片复用 Web 的 turn 投影和 `showTurnChangedFiles` 偏好。NSH 历史页保留 assistant 快照，以及附在消息上的 idle／跨页边界。卡片只在该轮结算后由最后一条 assistant 消息渲染，默认显示三个文件。纯前插旧历史时，旧页的 idle 标记不会清除内容未变的已结算回合快照卡片。主目录读取该轮历史快照，关联目录使用同一轮的工具快照；打开单文件或全部变更走 `NativeChangesSheet`，撤销由既有历史动作确认并提交到执行周期的起始用户消息。卡片展开和摘要补齐沿用原生 transcript List 的布局与滚动所有权。
- 会话内 Changes 卡片读取历史 diff 失败时保留已有文件预览，不显示重试行。回复中断等静默状态在正文末尾显示单行本地化提示，位于 Changes 卡片和操作栏上方。已结算的中断回复保留 Fork 和已有耗时，正文为空时禁用复制。常规错误仍可显示诊断信息。
- 会话内 Changes 卡片沿用移动 Web 的主题配色。外层和文件列表分别将主题前景以 5.5% 和 2% 混入背景，在浅色和深色下区分正文、卡片与文件列表。
- 会话的文件菜单、消息里的项目文件链接和附件、工具打开入口及 Changes 文件预览，使用同一个高位原生半浮层，下拉可直接关闭。从文件列表打开时可返回列表。文件名和预览操作在同一行。HTML 默认内联显示，可切换源码或全屏；GUI 预览失败时，等它完成关闭再使用内置 HTML 渲染。Markdown 直接使用原生文件读取和正文渲染，跳过 GUI 插件发现。预览隐藏 frontmatter，项目内相对图片以 Markdown 文件所在目录为基准，先去掉 URL 查询串和锚点，再解码文件名。配置朗读时显示朗读入口，朗读按渲染后的实体字符匹配段落，并滚动自己的文件视口。
- 文件预览正文使用半浮层的完整可用区域，GUI、HTML、Markdown、源码和媒体视图都无额外安全区留白。Android 会话资源半浮层默认等待当前 Host 的 GUI 文件匹配。命中时在原半浮层挂载同一 ticket 的 WebView，标题、插件操作、源码切换和关闭共用一行 header，正文手势交给 WebView。未匹配或加载失败后回落到资源视图。从文件列表打开的预览在关闭后返回列表。原生端管理准备超时，已挂载的预览保持到用户关闭或租约失效。
- 聊天正文中指向当前 Host 文件的 Markdown 蓝链直接打开原生文件半浮层，并保留源码行号。项目目录外的文件以其所在目录为预览范围，仍使用当前 Host 的资源读取授权。
- 点击「读取文件」图片行优先用工具结果中的内嵌图片打开全屏预览，精简历史按所属消息补读。当前 Host 的会话只有路径时，项目内图片沿用会话文件预览，项目外图片用该文件所在目录打开预览，继续经过 Host 授权和资源 lease。经 Hub 打开的远程会话从其工具结果显示内嵌图片。
- 文件浏览器沿用移动 Web 的目录标题、关闭／返回／刷新图标、搜索框和带分隔线的单行文件卡片。目录显示箭头，文件显示共享格式的大小，搜索结果显示项目相对路径。原生 List 继续管理可见行与回收。
- 会话文件浮层、项目文件页和联系人附件共用单行预览操作栏，文件名和带本地化无障碍标签的图标按钮同行。普通文本提供复制内容，HTML 和非文本文件提供复制路径，适用格式在栏内提供源码、全屏或系统预览。
- 整份源码使用 NSH 只读 Editor，贴边显示行号和语法高亮，长行自动折行。指定行跳转继续使用带高亮的源码行 List，富文本 Markdown 保留自己的阅读布局。
- Changes 的首次 status/目标文件读取与 page-operation 的 reader 创建在同一 effect 内执行；不能仅监听 `open` 后在 `untracked` 中读取尚未替换的 reader。内容按 reader 身份重新绑定，status/diff 通知不重建内容或触发首次读取。无目标 path 的历史入口保留列表，显式点选文件后展示 diff。
- 会话里的历史 Changes 半浮层属于在 `Chat` 生命周期内只创建一次的页面内容。`NavPage` 重新读取 children 时复用同一区域，原生 presentation、reader 和关闭回调留在同一次打开的生命周期内；从 settled 轮次打开文件后半浮层不重建（`chat-changes.test.ts` 的 iOS 导航用例守护）。
- commit message、未插入 highlights 与编辑 revision 由 reader 身份边界外的 Changes owner 持有。同 Host/目录的 operation 或 lease 更换只替换 reader/generation 请求控制器；新控制器共享草稿，pending/error 不继承。旧控制器 cleanup 后禁止编辑和生成，异步生成同时受捕获的 reader/current、serial 与共享编辑 revision CAS 约束。草稿不使用全局目录缓存，不在不同 Host/目录 owner 间共享。
- Sheet 的代码差异直接使用 `nsh/base` 的 `DiffView`（词级高亮、源行号、3 行 context）；不再为 patch 建手写逐行 List，也不把 before/after 画为两个代码块。单文件顶栏把返回、文件名、预览（不带行号）、换行、行内/并排和关闭排在同一行，路径和变更范围作为文件名的次级信息。布局默认仍由 canonical preference 决定，顶栏切换只覆盖当前 Sheet。刷新和跳到首个变更不放在顶栏；加载失败的错误行保留重试。diffing/可见行构造/横向滚动/context 由内置组件所有；JS 仅在 diff snapshot 更换时解析导航行号，不在滚动事件反复扫描 patch。NSH 0.4 patch ref 的 reconstructed-text 偏移需通过 `nativeSourceHunks` 还原为源行号。初始 targetLine 定位到内置组件提供的对应或最近 hunk，不保证超长 hunk 内的精确目标行；此处仍是与原行级跳转的已知差异。
- Changes 的 `DiffView.classes.content` 使用 `select-text`，仅启用正文 Text 的字符选区；其他 parts、行号选区、字体、wrap/layout、虚拟行身份、导航回调和 Sheet detents 保留。阶段一仅交付单视觉 Text 的开关，UIKit 长按单词、手柄和精确 substring Copy 待主会话新包实测。没有添加跨 Text 的 `View selectable`；跨 soft-wrap/源行与 split 两侧隔离仍未完成，公开接口边界与 source-offset 后续方案见 `CHANGES-VALIDATION.md` 的字符选区阶段一。
- 工具 patch 别名归一为 apply_patch。多文件编辑打开 Sheet 时先显示同次调用的文件清单，即使首项只有路径；选中文件查看历史 diff，返回可切换文件。单文件工具有差异内容时直接打开 diff。历史 diff 不回读当前 Git。显式空 before/after 是有效干净快照，不能冒充缺失历史而查询 Host。刷新失败保留现有 diff；异步原生 ref 受 snapshot/页面 fence 约束。
- Changes 的 NativeComposerChanges/NativeChangesSheet 接收同一 canonical appearance 的 nullable diffLayoutPreference：inline→unified、side-by-side→split；dynamic 按 Web 的 viewport 1100pt 阈值与新文件规则选择。未知/无效只在显示层回退 unified，不确认为成功默认、不另读设置。布局偏好不进入 reader/diff remount key，也不复制正文或重读 Git。工具的 metadata.files/filediff 保留校验后的文件 status，完整历史正文无需补全也能正确选择新文件布局。共享 appearance/root 已由 main 装配；精确端口及未完成的 oracle/UIKit 验收见 `tests/chat-changes-layout-contract.md`。
- Projects 的目录注册、全局搜索、归档入口与新工作树路由由 application 接入；设置中的 Bots 进入 `AssistantSettings` 而非聊天列表。Bot/计划页面收到实际 nav 顶层 active，覆盖页和后台不继续刷新；已确认写入的 `schedulerSynced:false` 不能重放创建或删除。
- 大搜按移动 Web 的独立页面布局，返回与搜索框同排，下方横滑分类显示命中数。结果复用 Web 排名，全部视图混排，各分类在有查询时默认显示前五条，列表末尾可独立展开。聊天结果同排显示标题、时间和所属项目，正文命中保留摘要及精确消息定位。
- iOS 大搜复用设置搜索的 UIKit `UISearchTextField` 和系统材质，iOS 26 使用交互式 Liquid Glass，旧系统使用系统模糊材质。打开时自动聚焦，系统负责清除、选区和输入法，只有已提交的文本才触发原有查询防抖。Android 和未注册该控件的宿主使用 NSH 原生 `Input`，Android 胶囊使用轻量实色材质。
- 计划页右上角 Bot 进入页面时播放移动 Web 的问候节奏，结束后收回为头像。计划主标签沿用移动 Web 的任务状态筛选。历史以紧凑卡片呈现项目/目录、耗时、状态、开始时间和触发方式，有会话的卡片可整张点开。按任务查看历史时，顶部筛选胶囊可清除。历史列表滚至底部自动读取下一页。iOS 计划页的任务和历史刷新由当前页签图标反馈，列表保留已加载内容，下拉释放后刷新不保留额外顶部 inset。Android 继续使用系统下拉刷新手势。
- Projects 的待回答/待授权由唯一根 `observeRuntime` 聚合读取 live Location 的 form/permission，初次激活及重连先读权威快照，按 Host/generation、目录和 request/session 身份处理事件；失败保留 prior 并标记未知，不把失败当空集合。查看会话只清未读，不解除实际阻塞；行沿用 Web 的 question → permission → running → unread 优先级，不拥有请求或新流。
- Projects 正文以 350ms/6pt 长按在当前可见目录或置顶 scope 内拖排。首页不提供额外排序 Sheet、工作树拖柄或项目上下移菜单，ProjectDetail 保留工作树 handle。真实行/viewport/content 测量、边界滚动及 root Scroll 单一手势租约由 `projects-order-touch` 所有，提交携带捕获的 scope/可见 IDs；取消不写入，ACK 后读取失败仅回读。`ProjectsHome`/`ProjectDetail` 的 `active` 必须由装配层提供真实导航顶层状态，覆盖页会退役 page-operation 并释放手势。独立 Foundation UIKit 载体与未验边界见 `projects-order-VALIDATION.md`、`tests/projects-order-uikit/README.md`。
- 首页项目头用 `projects-summary` 一次性汇总所有已知可见根会话，复用 Web `createSessionOwnershipIndex` 的主目录/外部工作树/嵌套项目归属规则。不再只统计主目录，也不从持久排序后的第一行推断最新活动；活动时间取所属记录的最大有限 `updated`。主目录或任何已知工作树仍有更多页，或根 `sessionIssues` 标记其失败/待处理时保留 `+`；客户端已翻到末页不能抹去目录失败。分页、隐藏/失败快照和会话过滤仍归原 controller；summary 不新增 GET、全局存储或输入订阅。未知拓扑、未拉取的远端页面不被宣称为完整目录。
- 目录显示条数归页面 controller，而非会随折叠卸载的 `DirectoryRows`。每目录默认 3、更多加 7、显式更少恢复 3；目录间独立，页面/连接销毁后释放，不做跨 Host 或跨进程持久化。完整 index 的已缓存行只展开，不因为 `loaded:false` 就另发列表请求；超过已知行且目录仍有远端页时才读取。工作树首次展开可补首个目录页，已加载的工作树重开不隐式取下一页；下一页必须由更多动作接纳。真实局部证据、当前 Host partial 限制见 `PROJECTS-SESSION-ACCEPTANCE.md` 批次 C。
- Projects 的已加载 bucket 只在新 index 仍 `hasMore:true` 时保留 head 边界及更旧的已读 tail，并保留原分页终结状态；确认完整 head 则清除旧 tail 和 cursor。失败目录仍走原保留分支，不把失败空 snapshot 当完整空结果。Web 对应的客户端翻页证明是其 store 的显式 `loadedMore`，不是 NSH bucket 的数量阈值。两端同一17条窗口的刷新/局部重试与跨 Tab ID 集合证据见验收矩阵批次 E；真实完整目录恢复不在该证据内。
- 根 `refresh()` 的目录展示与通知完整性分离：成功目录可更新；失败、待处理或没有完成证明的目录保留 prior，冷启动允许 index 保存行作为展示 seed。已确认完整的空目录正常清空；分页 head 只保留边界以后的已读 tail，不让旧 head 覆盖新数据。`notificationCatalog.sessionIssues` 暴露局部未完成状态，Projects 显示本地化提示和显式重试；该重试复用根 writer 与原 Projects refresh，不新增轮询、状态源或隐藏写入。成功的其它域可证明 Host 可达，但 `online` 从不授予全目录完整性。receipt 仍保持 sessions failed/unknown，通知 peek/claim/live admission 不因可展示而放行；明确的 `notification_catalog_incomplete` 是等待就绪，不冒充通知设置读取失败。通知事件保留在原 admission 队列，完整 receipt 到达后由既有根恢复接线或显式恢复重试，已消费事件不重复发送。真实持续失败与隔离恢复边界见验收矩阵批次 D。
- Detail 的专用工作树 handle 由 `projects-order-gesture` 的 raw touch/responder 所有：按下捕获几何并取得根 Scroll 租约，grant 返回 true，位移超过 8pt 才拖排；父横滑不得抢租约。Detail 原生 `popOnSwipe` 与根 Scroll 的 `scrollable` 同受该租约控制，释放/取消后恢复，不能永久关闭系统返回。释放后等待中的测量仍受页面/Host/成员 fence 约束；可选 phase 审计只供独立 fixture，生产不记录内容或坐标。
- 工作树 header 几何登记按原生 ref 身份所有。同路径的新对象行可能先登记再卸载旧行，旧 cleanup 只能删除自己登记且仍为当前值的 ref，不能按路径无条件删除新行几何。Projects 专属 fixture 的前台 admission 通过实际 `loadConnections({ forceReconnect: true })` 先撤销 root readiness 再确认快照，保留已挂载 display，确认前 active=false；它不替代 production root 的 runtimeLifecycle。
- Projects、项目、工作树和 Chat 菜单的新会话入口打开 `NativeNewSessionPage`，不能在打开页面时创建服务端 session。目录注册的主要添加动作进入该草稿页，快捷添加留在注册页。首次发送立即以稳定 inputID 显示预览，并持久化同一 ID、创建 receipt 和完整附件/引用/选择快照。完成 staging 后在同一 `NavPage` 内将内容交给 Chat，保留原导航栈位置和返回路径。`new-session-admission` 在 Chat 活跃后只自动尝试一次；未确认需显式重试，源清理失败不得重放已 admission 的命令。销毁等待发送 flight 后释放 source owner，临时覆盖不释放。创建结果未知只能显式绑定已核验的空闲空会话，不重复 create；详见 `NEW-SESSION-VALIDATION.md`。
- 项目首页加号通过锚定菜单列出新增入口和实例。编辑项目、目录注册、工作树列表和新工作树表单由首页自己的 Sheet 承载，不推进主 NavStack，也不改变设置 Tab 的二级页。编辑复用 `SettingsProjects` 的 dirty/busy 离页保护，目录与工作树提交期禁止拖关；新工作树表单在同一 Sheet 内展示，不叠加第二个初始弹层。主添加/工作树创建后的新会话草稿只在 Sheet 关闭完成后进入，Host/前台范围失效会丢弃该 continuation。详情实现仍保留普通导航页供其它入口使用。
- `ProjectsHomeSheet` 的本地关闭与Host操作权限分离：后台挂起会退役epoch，即使同Host恢复也不能要求旧epoch才能取消/关闭。关闭仍经过原dirty/pending guard及真实UIKit completion；只有接纳关闭后的导航continuation与执行时都通过原current检查才可导航。过期回调不接纳新continuation，不因修复本地关闭而放行旧Host写入；完整UIKit复验见验收矩阵批次 L。
- 首页文件树的项目与会话更多菜单使用同一个首页选项目标，内容仅在打开和关闭期间挂载。项目沿用共享 `buildProjectMenuItems`，工作树、文件、更改归入普通操作卡片，「关闭项目」单独放在最下方的卡片，两组间距为 20pt。会话使用共享 `buildSessionMenuItems`，删除单独分组，运行时保留原生停止动作。动作在 `NativeSheet` 完成关闭后复核原页面 Host operation 与行身份；关闭确认和删除确认再次复核。iOS 模拟器验证了任务菜单下拉关闭，Android 模拟器验证了任务菜单打开、关闭并继续侧滑。iOS 的系统外缘、遮罩和停靠高度受 UIKit 控制，和移动 Web 有可见差异。
- `ProjectDetail` 的工作树草稿由 `projects-worktree-form` 所有，分别持有新/现有分支；切模式不串值，取消稿不持久化。重新打开生成随机分支/目录，已知工作树名与分支碰撞时只替换未编辑的默认值；十次随机碰撞后使用检查过的数字后缀，不拿未核验时间戳当唯一证明。用户已编辑的值不自动改名，仍须服务端校验。新分支编辑同步目录 slug，手动目录修改保留至下一次分支编辑或显式重置；现有分支独立填充目录。源分支/现有分支继续使用带搜索及本地/远端分组的 `NativeSelect`。
- 源分支默认直接复用 Web `worktreeSourceBranchPreference`：当前目录分支集内有效的成功偏好→主工作树当前分支→main/master→首项。primary-root/status/branches 与 Storage 读取受捕获的 page-operation 和表单代际约束；迟到默认不能覆盖用户选择，失败保留既有草稿并提供显式重读。设备偏好按连接 ID/URL/授权身份隔离，使用 `worktree-source-v1` 新命名空间；不读取其它 Host 的偏好。只有创建确认后才保存新模式源分支或现有模式选择，取消不保存，失效偏好在再次解析时清除。偏好保存失败保留本表单内已确认 path，重试只保存偏好、不重放创建；跨销毁/进程的创建未知结果仍未完成。
- 字段预校验在 touched 后300ms防抖，等待期间禁用创建并显示加载反馈。单个表单最多一条网络校验和一个最新待校验稿；输入变更、模式、关闭/覆盖、Host/operation 变更均使旧响应不可采用，不宣称物理取消原生 HTTP。分支/目录错误在字段旁展示，网络/未知校验错误单独展示并可显式重试，拒绝不清稿。无关状态更新不触发请求。名称规则仍复用 `worktreeNames`；提交仍由 controller 再校验再创建，而不是相信 UI 曾经成功。
- 分支 picker 直接复用共享 `branchSearch.rankBranchesForQuery`：本地/去前缀远端分别排序后按模糊相关度合并匹配，保留其他本地/远端分组；显示远端短名、提交值保留 `remotes/`。无匹配仅增加提示，不抹掉其他行；成功空目录与读取失败各自呈现。`NativeSelect` 的可选 `searchResults`/`listHeader` 负责排名结果与状态头承载，普通调用继续子串过滤；定制调用在非 iOS 也走同一内容+NativeSheet fallback，不能静默忽略扩展。关闭不排名，重开重置定制查询，原 List/ref、primitive value key、键盘与密度合同保留。
- 表单上下文读取拥有 single-flight 门：同一活跃读取中重复刷新不叠请求；失败保留已知分支、选择和草稿，首次失败仍未就绪，只有用户显式重读才恢复；成功空分支集才替换旧目录。关闭/失效后迟到响应不发布，也不继续发后续 status 读取；不宣称物理取消已发 HTTP。分支刷新使用原 branches GET，并非额外执行 Git remote fetch。
- 完整 UIKit App 已通过正常连接入口接入匿名隔离 HTTP Host，实测已知目录→503保稿/错误/重试→显式重试成功空目录→显式刷新恢复三条→关闭保稿/取消；同 Host、暗色 Web 生产页面对照及其缺失错误入口的修复见 `PROJECTS-SESSION-ACCEPTANCE.md` 批次 I。该证据不证明真实 Git 写入、首次失败 unknown 的 UIKit 全链路、跨进程恢复或完整布局字体一致。
- 工作树表单的字段 `Scroll` 与固定 footer 分离，footer 不在 Scroll 中；取消在左、创建在右且等宽，加载/预校验仍使用原表单 owner，提交与关闭保护不变。`worktreeFormLayout` 只映射 Web 已有字段6pt、字段组24pt、主体16pt inset、36pt控制/动作等有限几何，遵守 canonical padding scale，不遍历任意样式。标签/按钮、输入、辅助文案分别消费 canonical uiLabel/markdown/micro 字体，保留 Host 字号与字体；新/现有模式文本跟随 Web 固定14pt/20pt。输入 surface.elevated（Native card）、动作 surface.muted（Native secondary），不新增色值或第二份设置。
- 首页“新工作树”从72% detent开始，可展开到98%；其 `viewportDetents` 显式按实际 UIKit window 高度取比例并受 maximumDetentValue 限制，避免把72vh误当可用高度的72%。默认 NativeSheet 消费者仍按原可用高度比例，不改变其它Sheet；非iOS保留NSH Sheet和72%窗口高度fallback。UIKit仍拥有系统grabber、材质、尺寸/键盘避让和真实关闭completion，未引入自绘backdrop或滚动offset补偿。P06 header为Web的32pt handle区留出内容空间，不能因使用系统grabber而删掉标题布局。完整局部证据与系统几何残差见验收矩阵批次 J；其它入口、软件键盘/IME和全量UI仍须单独验收。
- iOS `NativeSheet` 的 Dialog 根通过 NSH `env(keyboard-inset-height)` 只预留一次原生键盘占用区；pageSheet 自动展开不等于内容自动避让。该预留位于字段 Scroll/footer 之外，由 native 环境驱动，不订阅全局keyboardFrame、不写滚动offset、不再采用消费方旧的marginBottom补偿。默认隐藏时为0，非iOS仍由原Sheet所有；完整P06键盘/拼音局部证据见验收矩阵批次 K，不代表其它Sheet或全部IME组合已验收。
- 字段标签持续可见，提交中禁用模式、输入、选择/刷新及取消，首页 Sheet 继续使用 pending 关闭保护；确认创建后若仅偏好保存失败，字段锁定并允许重试收尾。GitHub Issue/PR 起步、完整布局/字体/底部动作和真实创建/未知结果恢复仍未对齐/验收。批次 F 的两次校验/一次创建是旧的提交前校验 fixture；新增 touched 拒绝→显式重试→提交再校验的证据见 `PROJECTS-SESSION-ACCEPTANCE.md` 批次 G，分支搜索/恢复边界见批次 H；不能把合成 Host 当真实 Git 写入。
- 首页项目与置顶卡片按 `MobileProjectCard` / `mobile.css` 的 project-shell 结构：单一无描边原生玻璃外层，74pt 标题行、38pt 图标、24pt 外圆角；内层 16pt 圆角分组、40pt 会话行、42pt 工作树头。分组与分隔线使用当前主题前景的浅色 6% / 暗色 3%，不复制固定主题颜色；会话背景透明，不保留整行选中填充。空操作反馈不占据 page gap。原分组拖排、横滑、分页与关闭项目确认逻辑保留。验证边界见 `PROJECTS-HOME-SHEETS-VALIDATION.md`。
- 对话归档成功后，现有 `NativeToast` 在顶部浮层显示撤销和查看归档。归档确认开启与移动 WebView 一致的 5 秒窗口，页面操作失效时撤销入口随之清除。圆弧由 NSH 的原生动画推进，数字每秒更新；系统减少动态效果时仅更新数字。撤销沿用原归档恢复请求和父子顺序。
- 新建 Bot 的目录、模型、variant 与 Agent 上下文仅由实际活跃 Chat/新会话 composer 发布；根装配持有一份 generation-scoped 只读投影，打开编辑器时捕获副本。没有发布过选择时保持未知，不能从首项目、recent 或消息历史猜测。Host 代际变化后旧投影不可用；Bot 默认值仍由 `features-bot-defaults` 按 Host 配置与实际选择优先级解析。
- 设置中的项目页直接由 `SettingsProjectsPage` 所有唯一 `NavPage` 与 dirty 返回保护，不外套第二个导航页。其它 Settings 收到真实顶层 route active，并传给 Voice 模型 manager；覆盖页/后台停止状态轮询，恢复只重读，不重放已确认的下载或删除。
- 设置路由携带打开动作捕获的实际目录；Chat、项目、工作树及搜索进入的二、三级设置持续继承同一上下文，不猜首项目或最近目录。搜索中的设置首页使用独立原生导航页且不重复内容标题；全局 Tab 没有上下文时保留全局语义。归档预览携带该条会话自己的目录；恢复走 Host `PUT /api/yuri/sessions/:id/archive`、`archivedAt:0` 并验证返回身份/目录/归档状态。写入确认或结果未知后读取失败只重新读取，不盲目重放恢复。
- 连接列表的重命名/编辑通过独立原生导航页打开；成功的元数据保存只替换 `app.connections`，不写当前 transport authority，不触发重连。跨 origin/Relay 的改变必须显式重新授权，提交携带原 ID/version；仅原生返回 `runtimeInvalidated:true` 才重建当前 Host。编辑器与重新授权共用系统导航，不保留已失效的旧 version 表单。
- About 与移动 WebView 共用分组顺序。Host 更新入口位于 Yuri Service 版本旁，客户端检查与 Feedback 同排。设备 Beta 偏好选取两条独立更新链路的检查渠道。Host 更新重新读取精确 plan 并显式确认，未知 POST 只通过 GET 核验。客户端使用安装包配置的签名更新源，下载后在下次启动应用。诊断默认关闭，开关为设备偏好。唯一根 runtime sink 保存有界匿名结构事件，JS 与原生宿主校验白名单。用户可通过系统分享导出日志，Host 失效取消并清理分享租约。具体合同见 `tests/settings-about-contract.md`。
- Sessions 清理设置复用 Web 的候选策略，并由唯一 Host-generation 根持有偏好、候选扫描与恢复记录。当前上游删除会中断运行并递归处理 child，未提供覆盖全部 OpenCode 客户端的原子资格检查或持久操作回执，因此核心阻止自动、手动和失败重试清理，scheduler 不启动 timer；偏好保存、扫描和已确认结果的只读核验仍可用。此安全门不是清理完成，不能以用户确认、Host capability 声称或本地锁解锁。
- Goal 的唯一 authority 是 `createChat().goal`，UI 只 observe/present，不再创建 controller；typed/armed Goal 先于普通 queue 分流到原生命令，不画普通 authored/inbox 项。命令未知结果保留 journal 且不重播，ACK 后 GET 失败只刷新读取。`chat.tasks()` 在 tool/权威历史边界更新，正文 token 与输入不扫描历史；busy 仅影响 live glyph。Tasks/Changes 展开共用一个 Chat 本地 owner，隐藏关闭两者。
- 普通会话位于最新端时，在状态行、队列、输入框及安全区背后绘制 `composer-scrim`。渐隐层向上超出 16pt，向下 40pt 内过渡到 90% 不透明度。预览和完整编辑共用这层遮罩，向历史滚动时随附属区淡出，全屏编辑使用实底。
- Composer 附属区顺序与 Web `ChatInput` 一致：Changes/Tasks 状态行 → `NativeChatQueue` 共用底卡（inbox 紧凑行在上，Goal trailing 在下，两者都有时才分隔）→ 唯一玻璃输入框。没有队列、Goal 或错误时不留下空壳。底卡采用 Web 的 20pt 圆角、浅色半透明边框/暗色前景 4% 叠色。有排队内容或队列错误时，底卡相对输入卡左右各内收 8pt，输入卡覆盖底部 16pt 装饰留白。队列首行预览、左侧删除、右侧编辑/steer 与 Steering 状态为行内控件；原生 inbox 与 Web inbox 一样不开放排序，禁用拖柄表示该能力状态。证据及真实队列/长语言未验项见 `COMPOSER-QUEUE-VALIDATION.md`。
- PC 普通会话在输入卡正上方放置 `DesktopComposerStatus`（位于队列底卡之上）：左侧待提交改动，右侧任务（当前任务文案、进度环、计数）。助理表面和只读子代理会话不显示；两者都为空时不占高度。右侧 `DesktopWorkStatusPanel` 保持原有内容。
  - 浮层由每个会话视图的一个 `createNativeChatStatusPopovers` 互斥控制；模型／Agent 弹窗、Goal、全局弹窗、会话切换器、视图失活时收起。
  - 点文件在右侧工作台打开单文件 diff（暂存、取消暂存、撤销在该页完成）。提交：本地单仓库打开 Git 侧栏；多仓库、远程和 mini 窗口打开共享同一 owner 的 `NativeChangesSheet`（mini 窗口的文件也在此打开）。
  - Git 状态除运行时事件外，在回合结束、diff 页写操作和 Changes 写 journal 结束时重读。
  - 缓存的 workspace status 只用于展示。写操作面板须持有当前 reader 自己的一次读取；reader 被替换时面板随之重建。
- 队列首行复用 Web 的消息引用识别。内联附件显示原生图标和文件名，Host 的本地文件 URI 用于将引用路径还原为附件名。首行没有附件引用时保留数量提示。预览只订阅该条 inbox 的 payload。
- workspace MCP 先打开 `NativeChatMcp`，不直接跳设置；系统 Sheet 真正打开且前台活跃后才读取该目录的 config 与 v2 `mcp.list`，两域独立保留成功结果，关闭不请求。每行开关读取实际 status，不乐观猜 connected；POST 结果未知/ACK 后回读失败时保留待核验状态，刷新只 GET，不自动重发。相同 Host 的关闭/重开或 lease 更换不丢该待核验状态；完整 Chat 销毁/杀进程后的 mutation journal 尚未持久化，不能宣称跨进程恢复。新增动作等待真实 dismiss completion 后进入同目录 `create:true` 的既有 MCP 编辑器。当前 UIKit 只读验收不切换用户 MCP 服务。
- QuickJS 的 Intl 没有完整 IANA 数据。`schedule.dateContext` 从 captured Host scope 取得 Foundation 真实 offset/transition 表，JS 校验后将其作为 Luxon ZoneLike 交回现有 cron-parser；不切 UTC、不手写 cron 算法，也不猜范围外 offset。运行预览只在四个真实结果和格式化均成功后显示，失败保留完整异常链。该桥是只读本地计算，不创建或修改真实计划。
- 远程桌面使用独立全屏原生路由，关闭回到原 Chat/Tab。原生层使用 captured Host/generation 的认证直连或同一授权 E2EE Relay WS 子流，JS 不持有 URL 凭据。iOS 和 Android 接收 Host 切到 JPEG 时发出的 `{"type":"transport","transport":"tunnel"}` 通知，在真实 Image 解码后 ACK 并进入可操作状态。NSH 通过这一兼容流接收画面，直连、Relay 和设备输入分别验收。

## Wire contracts

完整 context overview 的生产接线合同与验证边界见 `CONTEXT-USAGE-VALIDATION.md`。`model.ts` 的 `contextRaw` 保留实际接收记录，`contextContent` 只保留初始 content 引用以识别后续正文覆盖，`contextOrigin/contextLive` 区分 GET 与部分 stream authority。统计复用共享纯 normalizer，不从瘦 `Message.tokens` 补 input/cache/cost。source adapter 在打开和结构变化时读取当前已加载窗口；`createChat.observeMessageCommits` 从原 writer 发送 snapshot 或单批已采用的 touched rows，不增加消息请求、SSE、polling 或逐输入历史扫描。未收到的指标为未知，失败保 prior；raw JSON 保留实际字段，stream/exact-fill 覆盖以明确的 `received/currentContent` 结构展示，不冒充完整上游 wire。

`ContextUsageRoute` 校验实际 Chat 的只读 `messageScope`，只在 overview 前台订阅；暂停取消订阅并 fence metadata 结果，恢复先重建一次 loaded-window snapshot。route 直接只读 session/catalog，显式 Retry 如遇消息读取失败，只委托原 Chat 的 `load(false, ['messages'])` GET lane；不新建消息 transport。统计 owner 同步处理全部 commit，UI 只消费 revision，不会因 signal batch 丢掉前一个 patch。

`chat.active` 仍是显示/交互 authority；`chat.syncActive` 仅为实际导航栈保留的同一个 Chat，在搜索、所属会话切换器与 overview 顶部时保活，不搜索其它历史路由或启动另一 Chat。main 在一次 batch 内更新两者，原同步 owner 仅订阅稳定的合并 demand；搜索→overview→Back 不重开 stream/poll。原 composer/Goal/audio 的 `active` 消费不变；send/command/stop/inbox mutation 与 Goal 核心也拒绝非显示态操作。observer 的 GET 通知晚于 resolved 更新，失败保留 prior，`hasGap` 未采用的新行不会作为 patch 发布；零监听不构造 patch 数组，销毁/Host 退役清除监听，回调异常隔离。快捷键按 Web 默认 `mod+p` 搜索、`mod+b` 会话切换；iOS 上需要外接键盘，不能宣称为触屏入口，也不增添 Web 没有的 header 按钮。

overview 颜色由同一根 `appearanceFromSettings` 解析出的 JS-only `contextUsageTokens` 提供，包含真实当前 Host（含自定义主题）的 `primary.base/status.warning`；不把 NSH 中性按钮 primary 当图表强调色，也不读取默认另一个主题兜底。没有扩张 Swift override 白名单；根 authority 未知时不虚构调色板。

NSH QuickJS 不运行 React runtime，也不能直接挂载现有浏览器 SDK transport。`runtime.ts` 是明确的 native SDK gap：逐条保留当前 Host shallow proxy 的 method/path/query/body，由 Swift 注入 Authorization。后端无需新增或重解释这些协议。

原生 `tsconfig.json` 不把 browser-only 的 `gui-plugin-entry.ts`、`gui-plugin-factory.ts` 或测试文件列为编译根；它们由 `gui-plugin-browser.tsconfig.json` 和正式 browser bundle 构建独立检查。原生 App 的真实依赖仍必须通过原生检查，原生 GUI context/resource 图守卫拒绝 SDK、Query 与 browser relay 入图；不能通过排除文件绕过实际原生 import 错误。

GUI 设备/资源 adapters 位于独立 `gui-plugin-browser/`，经既有 entry 接入；`GuiPluginDeviceBridge` 拥有客户端 clipboard/URL/toast/save/export，`GuiPluginResourceResolver` 只复用同 scope 的 ResourceWebPreviewTransport。PDF/PNG 复用 mobile 的真实 renderer，不是空 export adapter。新增 Swift 编译清单、Host-origin identity seam、Photos 配置和实际剩余字体/iframe/系统保存验收见 `GUI-CAPABILITIES-HANDOFF.md`；这些桥不授予 iframe 主 frame capability，也不放宽 Runtime allowlist。

独立 GUI 文档现在消费原生 bootstrap 的 `network.ready`。就绪时浏览器 HTTP(S)/WS(S) 交给 WK 网络栈，现有工作区和 Host fs 重写继续使用原通道。浏览器 fetch 强制 `credentials: 'omit'` 和 `redirect: 'error'`，过滤认证头并拒绝 URL token。缺字段或未就绪时沿用原 CORE_GAP 行为。

Apps 的 TS owner 位于 `gui-plugin-native-context-factory.ts`。iOS 库存探测离屏读取全局 inventory 与禁用偏好，无网络租约。完整离屏探测取得租约，用同一 GUI 文档执行插件 setup 并收集真实 `yuri.page` 注册，30 秒超时或失败时撤销原 ticket 并拒绝请求。Page 以选定 key 调用现有 `mountPage`，挂载确认后呈现原生 modal，失败时复用现有错误与重试。页面关闭等待 UIKit completion，随后释放确切 ticket 和租约。省略 `directory` 的文档不启用工作区 scheme resolver。原生字段和验证记录见 [GUI 对齐计划](./GUI-WEBVIEW-PARITY-PLAN.md#w4-swift-pagecatalog-桥)。

协议依据：

- 会话目录：`packages/ui/src/lib/session-index-api.ts`。
- 首页文件树、任务列表和会话切换器从同一索引快照的 `directories[].checkout` 按实际目录读分支。Host 未提供字段时沿用已有工作树绑定。项目根分支只用于同一项目 checkout 的会话。该字段随原有索引刷新消费，页面无需新增请求。
- 会话历史：`packages/ui/src/sync/session-projection-api.ts`，20 条 newest-first 页面，`cursor.next` 保持 opaque。
- Activity exact-fill：`GET /api/session/:sessionID/message/:messageID?directory=…`，Swift 统一认证；支持 native content 和 legacy info/parts，核对 message/session 身份，仍 slim 或缺失 parts 明确失败，空 parts 才是成功空输出。`slimActivityPart.ts` 是 import-free 共享判定，不把 task/render 依赖带入 Chat/picker。
- 工具正文/时钟：复用 `packages/ui/src/sync/session-tool-content.ts` 的纯映射；OpenCode 2 `state.content` 文本叶优先于 legacy output，顶层 `time.ran/completed` 是执行耗时 authority。NSH 只在没有顶层 time 时保留旧 state.time 兼容。
- 发送/队列/停止：`packages/ui/src/sync/session-prompt-api.ts`，`POST prompt` 使用稳定 ID 与 steer/queue；inbox 不伪装历史消息。
- 权限/表单：`packages/ui/src/sync/session-permission-api.ts` 与 `session-form-api.ts`。
- Bot 使用 `/api/yuri/assistants` 及独立 contact messages，不能按普通 session 读取或发送。
- 计划任务使用 Host `/api/projects/:projectId/scheduled-tasks`；`schedulerSynced:false` 是已写入但同步未完成。
- 文件读取使用 `/api/fs/read` 的文本响应；Git diff 使用指定文件的 `/api/git/diff`。

## Lifetimes and failures

连接切换使用 generation fence；旧连接响应不得写入新页面。请求和事件的凭据在 Swift 解析当前选中连接后注入，不在 JS 缓存 endpoint/token。失败刷新保留上一份有效快照，失败项目的计划任务保持可见。

根事件按原生 Host lease 接纳；A→B→A 时旧事件也不能修改当前在线状态或触发目录刷新。全局 SSE 重连后重新读取权威目录，旧 HTTP 探测不能覆盖新连接。单个业务目录请求的 401/403 只影响该目录；连接授权由全局 SSE 或设置探测确认。同 Host 读取已保存连接和前后台切换本身不清除授权失败；授权变更清除旧目录快照。主动断开只在原生确认后采用空选择，保留已保存的连接。

### 音视频资源

- 项目文件、会话文件链接和附件复用 `ResourcePreview` 与原生播放器。图片与 PDF 继续使用各自的预览。聊天文件半浮层在 iOS 通过自身的原生呈现锚点打开播放器、保存或分享窗口。
- 聊天 Markdown 正文中的 MP4、MP3 等文件链接可打开媒体预览。独立 Markdown 文件里的相对媒体链接以该文件所在目录为基准，公开 HTTP(S) 媒体与 Base64 内嵌媒体也复用原生播放器。
- 大于 25 MiB 的 Host 音视频从已有 `/api/fs/raw` 路由分段读取。Swift `RuntimeBridge` 和 Android `HostLease` 注入当前授权，直连和 Relay 共用同一个请求入口。每段最多 1 MiB，校验 206、偏移、总长、实际字节数和 ETag。换 Host、关闭预览或进后台会停止相关读取和播放。
- 聊天中可预览公开 HTTP(S) 媒体和解码后最多 4 MiB 的 Base64 内嵌音视频。公开地址由设备播放器加载，播放及导出均独立于 Yuri Host 的授权通道。远程会话里的项目内音视频经 Hub 的远程文件代理读取，按目标实例和作用域代际校验每段字节，需要支持该校验的 Hub 版本。远程会话继续限制外部链接和项目外文件 URL。
- 媒体呈现等待播放器或系统窗口实际结束。读取仍受单次请求时限约束，预览页关闭、切换 Host 或进入后台会取消进行中的传输。
- iOS 使用 AVKit，Android 使用 MediaPlayer 和系统播放控件。设备解码器决定支持的编码与容器。只有保存或分享大文件时才分段写入私有临时文件，写完才交给系统，取消或失败会清理未完成文件。联系人附件继续按原描述符验证大小、摘要和 generation。

### Native SWR continuity

- `createReadSWR` 为有保留快照的读取 owner 提供同作用域请求合并、默认 10 秒新鲜期、事件失效及在途响应隔离。项目会话索引与顺序、远程项目目录、助理目录、计划目录与历史及计划页助理头像共用这套调度。新鲜重访直接显示快照，过期重访先显示已有数据再静默校验，手动下拉强制读取。读取失败保留已验证数据，部分结果继续由各自 owner 合并。事件在请求进行中到达时，下一次读取会在该请求结束后重新校验，隐藏或授权变更会退役旧读取。根通知目录继续独立校验其完整性。
- Chat/新会话目录按真实 runtime scope（Host + lease）及目录隔离，偏好只按该 scope 隔离。最多 48 个资源、8 MiB 序列化上界；只保留 picker 所需偏好，不缓存完整 settings 或凭据。每次打开都后台 GET，重叠请求共享 flight；空模型/Agent seed 不当作 ready。各域独立发布，不等待其它请求完成；刷新失败保 prior，partial provider 不能覆盖已有 populated 完整目录，未改变响应保留引用。确认偏好写入递增 fence，较早 GET 不能覆盖它。Bot/计划选择器仍由其 editor 拥有 Provider 目录，打开会强制调用该 owner 的 reload，不声称已共用同一目录缓存。
- `createChat` 仍是唯一 writer。普通本地会话重开同步展示 `history-cache` 的内存窗口。同一 runtime generation 和授权域内，最近 10 秒由 Host 确认的空闲、连续、已结束窗口可跳过消息 GET，仍读取会话元数据、活动状态、队列、权限与表单。只有在元数据读取成功且消息校验仍有效时才恢复 `messagesResolved`。确认过的空窗口也可驻留内存。冷启动磁盘、过期或有缺口的窗口使用原 GET/分页/合并路径校验，失败保留已展示内容。磁盘种子仅用于展示。显式刷新、消息变化、revert、断开重连等会触发校验，单次打开的初始 stream ready 与在途消息读取合并，回放中的变化保留一次后续读取。原生远程会话走自己的读路径，但也按 `history-cache.ts#nativeHistoryCacheKey` 的远程分区（Hub 授权 + 远端 Host/实例/代际）读写展示 seed，授权退役与远端 lease 撤销仍精确擦除；助理对话仍按各自读路径加载。
- 初始/翻页成功、exact-fill 后以及会话离开前台或销毁时，把当前展示的完整窗口交给 `history-cache`，包括压缩记录、推理中的回复和事件流新到的步骤。尚无 Host 页面确认的行（stream overlay、本地发送）记为 provisional，种子恢复时不作为合并锚点。下一次最新页合并时，未被确认的 provisional 行被移除。provisional 行或未结束的回复都不能获得新鲜校验，重开时一定重新读取。历史缓存不恢复 stream IDs、busy 或 `contextLive`。输入/token 更新不写历史盘，原 slim/full 保留规则继续适用。
- 没有种子且窗口里还没有 authored user 的冷打开会先挂起列表项，等首页和自动补载到最近一条用户消息完成后一次性呈现，不逐页增长。首页或种子已经落在 authored user 上（或已无更早历史）时立即呈现，更早的页继续在读者上方追加。新会话首发路由不挂起，保证首条消息的发送过渡。首页仍为 20 条；为找最近一条用户消息而自动补载的页依次加宽为 40、80、100 条（100 与 Host 按轮分页的上游单页默认值一致），长串工具步骤的会话只需几次往返。读者主动上翻和找到用户消息后的翻页仍为 20 条。是否读完沿用「短 raw 页」判定，并按该页实际请求的条数比较。
- 普通会话按整轮呈现：还有更早历史时，`chat.presentedMessages()` 从窗口里第一条用户发起的消息开始显示，它上方已加载的半截轮次先不显示（数据和缓存仍保留完整连续的窗口与游标）。向上加载时，如果这一页落在隐藏的半截轮次里、没有带来新的可见轮次，`loadOlder` 会继续翻页（最多 50 页），直到上方出现完整的一轮或历史结束。这样工具密集的轮次也只会在上方整块插入新行，不会让已显示的行从顶部长高。只有窗口里确实有被隐藏的半截轮次时才会连续翻页，其余情况仍然一次加载一页。
- 种子里没有最近一条用户消息（常见于 `partial` 磁盘记录）且窗口不完整时，同样按冷打开处理。原因是开场补载会让最新一轮的助手行从顶部长高，原生倒序 List 会把这显示成跳动。种子仍保留在 `messages` 里，Host 读取失败时用它兜底显示。
- 普通会话经 Relay 冷打开时，初次事件流 ready 最多等待 100 毫秒。若 ready 先到，随后的快照直接覆盖首次校验。HTTP 先开始时保留 ready 后的差量核对。消息页和会话元数据并行请求，正文在元数据检查后采用，期间 revert 换代时重新读取消息页。首次同步和断线恢复都受流与页面租约约束。
- Relay 送达事件用已经读取的队列正文和附件引用，按原输入 ID 立即显示用户消息。后续历史回显替换同 ID 的临时展示，回显前该行不进入历史缓存。未知队列内容、历史缺口和 revert 沿用快照读取。支持投影的 Host 对 NSH 请求的历史列表延后传送指定已完成工具的大段输出，通过原 exact-fill 在展开 Activity 时获取。
- settled 轮次的 Changes 结果与 Web `useSessionTurnDiffQuery` 一致：同一 `turnChangesCacheKey`（读取方式 + `turnChangesSignature`）视为不可变，不做后台重验。`history-cache` 按会话键在内存保存完整结果，并把 path/增删/status 摘要随同会话快照记录落盘（每会话最多 200 轮，约 300 ms 合并一次写入）。卡片挂载时同步读取，所以缓存命中时，列表行回收、load more 前插旧页、退出重进和冷启动磁盘种子都会和正文同一帧展示最终卡片。`state.loadTurnChanges` 对同一轮合并在途请求，失败不缓存，也不提供 retry。缓存未命中、读取尚未返回时，卡片标题下的增删统计行与 WebView 一样以淡色「···」占位，读取完成只替换文字，标题不会移动。文件正文仍在打开 Changes 半浮层时按需读取。授权未知的旧连接只用内存键，不落盘。clear、Host 内存重置和授权退役会一并清除这些结果。
- 输入框上方 Changes 对齐 Web 的 project git store。`chat-changes-owner` 按连接 ID、`authorizationID` 和目录，在内存保留最近一次权威 `git status`（最多 32 个目录）。新 owner 创建时同步使用这份快照，重进会话会直接显示最终的文件数和增删统计。首个 lane 若在 10 秒内已校验，就不再读取。过期时先展示旧值，再静默校验。lease 替换、重连、git 事件、展开和打开文件仍按原路径读取。确认目录不是 Git 仓库时删除该条目。读取失败保留已有数据。
- 会话顶部上下文摘要从 `createChat` 已加载窗口取最近 20 条消息的原始投影。元数据和模型目录独立读取，标题栏无需另拉消息页。项目列表里的手动同步使该会话的内存校验过期。
- 快速重开仍等待 Host 活动态确认。若看到新的进行中状态或活动读取失败，展示旧正文并在同一轮读取中校验消息。项目和任务列表继续订阅根 Host 的进行中及已读／未读状态，`session.created` 和运行期已确认的会话身份可在项目索引收录前接上完成提示。打开尚未出现在未读快照里的会话时，等 Host 返回对应修订号再确认已读。
- durable key 使用原生连接 ID + `authorizationID` + target kind/目录/ID，不使用 URL 或临时 lease。授权未知的旧连接禁用历史缓存；重新授权严格隔离。同一保存连接改变 direct/relay URL 不换缓存域，但分别配对生成的两个连接记录不推测为同一 Host，尚不支持把它们合并为跨连接的稳定设备域。
- 内存保留 12 会话，估算堆占用总计不超过 64 MiB。估算按行计算并缓存（行在未变化时保持引用），按对象引用去重：`tools`、`content`、`contextContent` 与 `contextRaw.parts` 共用同一批 part 对象，只计一次；不再为了估算序列化整个窗口。返回再进入时，刚离开的会话必须保留完整窗口，不能退回磁盘截断后重新向上翻页：写入时先淘汰其他旧会话；只有单个窗口超过整个内存预算时，才作为底线兜底只保留最新消息，标记 `partial`、游标未知，并且不带校验。NSH Storage 对整个 App 有 5 MiB（UTF-8）总配额，超出时直接拒绝写入，所以磁盘历史按 UTF-8 计 3 MiB / 150 会话 LRU 保留，写入前先淘汰旧记录腾出空间。同一会话的旧记录在新记录提交后才删除，除非只有删除它才能腾出空间。单会话磁盘记录上限为总预算的一半。超出上限的窗口只保留最新消息并标记 `partial`，游标记为未知，冷启动种子由首个最新页接管游标。磁盘记录在串行 lane 内、只为最新的写入版本生成，连续的分页提交只序列化一次。内存快照仍在每次提交时同步更新；同一会话的磁盘写入等最后一次提交后 1 秒无新写入再执行，冷打开的整段补载因此只在转场和首屏之后写一次。Chat 关闭时和应用离开前台、运行时挂起之前立即补写，并沿用补写那一刻的有效性，挂起不会让这次写入作废；清空、授权退役和更新版本仍照常拦截。生成时从最新一行往前按缓存的行大小累加，只序列化保留的部分。UTF-8 字节数由原生 `TextEncoder` 计算：输入都是 JSON 文本，孤立代理项已被转义，结果与逐字符计数一致，而逐字符 JS 循环在长会话的每次分页提交上要花数十毫秒。
- 磁盘记录沿用 Host 的延后输出规则（`session-turn-pages/native-payload.js`）：已结束的 `read`/`grep`/`glob`/`list`/`webfetch` 工具，输出序列化超过 16 KB 时存成 `slim: true`（图片也计入大小），展开时按需物化。运行中的消息保留完整输出。`contextContent` 与 `content` 是同一数组时只写一次，读取时按 `originalContentIDs` 恢复。这样大多数长会话的磁盘种子都能覆盖到最近一条用户消息。所有 Storage 操作共用串行 lane，使用 candidate journal → 内容 → 权威 index → garbage 清理，失败/中断保留旧 index；下一次访问清理 pending/garbage。事务期间会临时同时持有新旧内容，64 MiB 是提交后内容预算，不是峰值磁盘/JS heap 保证。损坏缓存只是 miss/读取失败，不能伪造服务端空成功。
- Host 退役只清运行期 cache；磁盘按授权域保留。写入捕获 generation 并在真正提交前复核，revert 边界同步废弃 seed/迟到写入；后台恢复后的新 lane 可继续提交。仅有序历史展示缓存，不缓存权限、表单、队列、Goal 或历史推断的运行状态。未来系统清理/删除所有连接的磁盘回收入口尚未接入；当前由 byte/session LRU 淘汰旧授权域。
- Sheet 搜索统一为 17pt、最小 50pt 原生 Input 与 44pt 清除触区；保留现有键盘导航/composition/AX registration。Goal 维持只读内容，使用单一内容 Scroll 与固定底部状态/动作；Tasks viewport 使用原生行测量总高，不再按固定 48pt 为每行预留空白。
- 非 iOS Goal Sheet 的 popup 必须提供确定的可用高度（扣顶部 safe-area、键盘与原有 12pt 间距），不能只有 maxHeight，否则内部 flex-1 Scroll 没有有界主轴，可能只显示标题。iOS 仍由 NativeSheet 过滤业务 popup 高度和键盘 margin，使用 UIKit 系统 detent/键盘管理；纯布局 props 检查不代替引擎或 UIKit 的实际可见性验证。

只有前台、当前聊天运行 4 秒 safety poll。已有快照、正在读取旧页或事件刷新已排期时跳过该轮，避免轮询额外触发一轮请求。旧消息分页只等待会影响历史游标的读取，与同轮未完成的表单、队列或权限请求并行。会话流合并相关事件、按资源刷新，输入草稿不触发请求或全局列表派生。隐藏聊天通过 `active` 停止同步；切换 Host 或进入后台时释放事件流。

Chat 直接消费唯一 canonical appearance 的 `messageStreamTransport`，未知为 null 时不启动会话流，不新增 settings GET 或偏好 owner。direct auto 优先真实 `/api/global/event/ws`，失败窗口串行回落 `/api/event?directory=…` SSE；Relay auto 选择 SSE，显式 ws 只尝试真实 session WS。根 `/api/yuri/events` 保持原 SSE。Chat start/stop/event 共同携带捕获的 `expectedHost` 与独立 `ownerID`，同 lease 的旧 cleanup 不能关闭替换流。WS replay 在 ready 前按原 writer 接纳，ready 先发布已缓冲正文，再调度权威 GET；失败保 prior/busy。SSE `id:` 只作为不持久化的 transport cursor，缺失游标或服务器 replay miss 均不能证明完整恢复。原生/fixture 验证边界及主装配端口见 `tests/session-message-stream-contract.md`。

根事件流恢复后，原生传输打开先补读运行状态和 Shell 清单，随后到达的 `yuri:event-stream-ready` 只启用实时事件。Host 单独发出 `yuri:session-work-ready` 表示上游恢复，仍触发补读。当前连接的认证设置读取成功即可恢复在线状态，通知目录仍等待它的各域快照完成。

iOS 和 Android 的缓冲 Relay GET 协商 gzip，解压后的单响应上限为 32 MiB，并受原有连接总预算约束。旧 Host 的非压缩响应继续可读，流式读取与 SSE 沿用原分块。

发送未知结果保留相同 message ID、文本、delivery 与附件快照，先 reconcile 再重试。失败不丢草稿；后续用户编辑不会被较早请求清空。联系人 generation 变化时清除旧历史，不跨 reset 合并。

引用与文本由 `createChat.setDraftText` 原子编辑，`insertReference` 确认后才具有结构化语义。草稿和未知发送各持有独立的 scope/sidecar 快照；失败重试不得借用当前新草稿。Bot/Shell 不支持的引用在核心明确拒绝，不能静默丢弃。输入不触发网络读取；候选查询只在 picker 存在时运行。

普通会话与新会话发送「@ 对话」时复用移动 WebView 的会话引用格式。正文保留 `@标题`，模型上下文携带会话 ID、标题和所属目录，供按需读取。提交仅使用草稿中已确认的引用，发送路径不读取被引用会话的历史。

队列取消未获权威确认前，不允许将编辑项重新发送。草稿恢复失败与写入失败分开重试，保留当前输入。Git status 失败不等于干净仓库；展开刷新失败保留前次列表，关闭时不构造每文件行。

原生凭据只存于当前设备 Keychain。与移动 Web 一致，主动扫码读到配对码或直连地址后立即发起连接，仅在 Host 要求密码时显示密码输入；粘贴链接仍需用户提交。首次启动收到配对深链时直接兑换，已有连接上的外部配对深链进入欢迎页的链接弹层确认。HTTP redirect 不转发 Authorization。配对兑换的一次性 secret 不写普通 Storage、日志或仓库。

## 完整验收范围与当前缺口

| 能力 | 当前实现方向 |
| --- | --- |
| 四主 Tab、原生导航、深浅色、多语言 | NSH 原生控件 |
| 连接与配对 | 原生网络、Keychain、相机 |
| 项目/会话、真实历史、消息、队列与停止 | 现有 Host/OpenCode 2 协议 |
| 模型/Agent、权限与问答 | 原生选择和交互控件 |
| Bot、计划任务 | 独立 contact 协议、原生编辑器 |
| 文件目录与文本、Git 文件 diff | 原生列表、TextView 与内置 DiffView |
| 会话照片/文件附件 | 原生 picker、摘要校验与原生上传；Bot 沿用独立附件回执 |
| 第三方 Solid/DOM GUI 插件、Eficy 执行 | 独立 GUI 文档已用真实 SDK 和合成插件验证文件、Apps catalog 和页面挂载。真实 Host、Eficy 与 iOS WK 网络仍待联调 |
| iOS APNs、Live Activity | 复用 Host 的推送接口及旧版 ActivityKit 状态与 WidgetKit 界面，见 [iOS 通知与实时活动](#ios-通知与实时活动) |
| 远程桌面、交互终端、自定义语音提供商、主屏幕小组件、Share Extension | 尚未与现有移动客户端对齐 |

### iOS 通知与实时活动

- 系统通知开关使用 Host 确认后的设置及系统权限。带 APS 权限的安装包注册设备 token。Host 为 NSH 的 APNs 点击附上连接授权绑定，NSH 只在匹配当前授权且目录可验证后打开会话、助理或计划。前台继续抑制通知横幅。
- iOS 17 起使用旧版的锁屏和灵动岛界面。NSH 从 Host 实时会话成员及待处理请求生成一条汇总活动，复用旧版五秒启动、状态更新及完成／错误撤下规则。活动 token 由 Swift 写入同一个 Host，后台更新和结束沿用该 Host 的 APNs 通道。
- 旧版安装包兼容原推送 payload。NSH 需要同时升级 Host 与原生安装包。签名和 Push Relay 配置见 [NSH README](./README.md#ios-通知与实时活动)。

表中尚未对齐的能力仍属于交付范围，不是可删减项。只有检查过的测试、构建和设备行为可以作为验收证据；headless 通过不代表 UIKit 布局、真实 Relay 部署、生产 Host 或相机/通知验证完成。Chat 的逐轮证据与视觉差异见 `CHAT-VALIDATION.md`。

Projects/session 全入口、P/C/R 功能和 F01–F27 逐帧场景的持续验收入口为 `PROJECTS-SESSION-ACCEPTANCE.md`。矩阵明确区分当前代码、fixture、真实 Host、完整 UIKit 和真机，未取得必要证据的行维持未完成。

## Android Host

`android/` 是与 `ios/*.swift` 对等的 Android Host：同一份 TSX、`nsh.json` 与 Host 协议，由
`com.longbridge.nsh.NshView` 渲染，入口为 `com.yee94.yuri.nsh.MainActivity`。

| 模块 | 职责 |
| --- | --- |
| `android/src/.../MainActivity.java` | 单一 `NshView`、`RuntimeBridge`、全部 Bridge 装配、`yuri://connect` 确认后发 `connection.link`、前台/后台与销毁生命周期 |
| `android/src/.../NativeHandlers.java` | 统一 Bridge 形状（`install`/`invalidate`/`setForeground`/活动结果）、主线程回复、结构化视图定位；`RuntimeBridge.setOnInvalidate` 统一撤销 |
| `android/src/.../AppearanceBridge.java` + `NativeFont*` | 语义色板与字体快照整包校验、`setThemeOverrides` 覆盖、状态栏图标配色、字体投影与 ticket；Android 不能应用 App 字体，非 system family 返回 `unsupported` |
| `android/src/.../DiagnosticsBridge.java` | 内容无关的版本快照、有界内存事件 ring、`ACTION_CREATE_DOCUMENT` 导出（有真实完成结果） |
| `android/src/.../AttachmentBridge.java` + `AttachmentReceiptJournal`/`AttachmentUploadPolicy`/`AttachmentRuntime` | `ACTION_OPEN_DOCUMENT` 选择、25 MiB/非空/SHA-256、prepared/unknown/retiring/retired 阶段与 64 条 journal；Host 传输与原始授权属 `RuntimeBridge`，通过 `AttachmentRuntime` seam 注入 |
| `android/src/.../ScheduleDateBridge.java` | IANA 偏移与 DST transition（`java.time`），cron 仍归 cron-parser |
| `android/src/.../NavigationBridge.java` / `FeedbackLayoutBridge.java` | 只读 surface 几何；无 AX identifier 时 anchor 返回 `null`，不改写布局 |
| `android/src/.../DatePickerBridge.java` | `CalendarView` 单日期组件，严格 ISO 日期、周起始与 min/max |
| `android/src/.../NewSessionPickerBridge`/`NativeInputMetadata*`/`NativeComposerSpellcheck*`/`ChatHeaderCollapse*`/`SheetPresentation*` | 逐项移植的组件生命周期；Android 无对应物时发 `unsupported` 事件，不伪造成功 |
| `android/AndroidManifest.xml` + `res/` | minSdk 28、targetSdk 35、configChanges、`adjustResize`、`enableOnBackInvokedCallback`、启动页与图标 |
| `scripts/build-android.mjs` | 复用 `stage-native-application.mjs`，直接用 SDK `aapt2/javac/d8/zipalign/apksigner` 构建并签名 APK |

Android 与 iOS 的有意差异：

- Android 去掉了共享间距和 Projects 首页几何的额外 0.9 倍缩紧。`MainActivity` 在启动和系统配置变化时用 `Configuration.fontScale × 1.02` 投影 NSH 字号和行高。

- Android 系统 `uiMode` 仍由设备管理。TSX 通过 `setColorScheme` 更新应用界面，`AppearanceBridge` 根据同一模式更新状态栏图标，启动和外观重置时使用系统配色，跟随系统模式时响应系统配置变化。Android 输入框和收起态输入提示使用当前主题 `foreground` 的 70% 不透明度，随应用主题和 Host 调色板更新。调用方显式设置的 `placeholderColor` 优先。
- 无 per-editor spellcheck、无 NSH 渲染卡的兄弟组件变换、无平台导航栏：对应组件只报 `unsupported`。
- 附件统一用 `ACTION_OPEN_DOCUMENT`（无相册专用 picker），不需要存储权限；导出使用 `ACTION_CREATE_DOCUMENT` 而不是分享 sheet，因此有真实完成回调。
- NSH Android 不暴露 JS `testID` 对应的 accessibility identifier，AX 绑定按结构定位并在歧义时拒绝。
- 高刷新率与长稳约束：`MainActivity` 通过 `DisplayModePolicy` 在物理宽高不变的前提下投票给当前屏幕最高刷新率（多窗口、画中画及 `onStop` 恢复 `0`）；iOS 主包通过 `build-ios.mjs` 写入 `CADisableMinimumFrameDurationOnPhone: true` 启用 ProMotion。`RuntimeBridge` / `ChatStreamRegistry` 原子核验 `ownerID` + Host lease 与单调代际防止聊天流退役竞态，Relay SSE attempt 退役时撤销子流并中断等待线程，`MainActivity.onDestroy()` 走专用 `shutdown()` 终止 executor；Raster/SVG/SendRowSnapshot 在 detach 或退役时取消待执行任务，仅对未发布给 `ImageView`/`Canvas` 的拒收或失败位图立即 `recycle()`，已提交渲染层的位图只清除引用交 Android 安全回收。
- 历史行虚拟化与防复发守卫：NSH `List` 按整行回收，单行内超过 24 项的集合（改动文件列表、Activity 节点、工具组 `parts`）统一使用 `NativeVirtualRows`（`<List viewport="parent">`），并由聊天页持有的有界写时保留表 `createNativeRetainedState`（上限 512 条，LRU 淘汰最久未写入/访问的已修改项，只读访问不写入表）保留展开态。历史 Bot 来信气泡使用单图静态 `StaticAssistantAvatar`（静态 URI 缓存上限 64），避免 30 Hz SVG 冲刷双端图片缓存；`NativeFileTypeIcon` 归一化 fallback key 并限制 256 条 LRU。`transcript-row-cost.test.ts`、`eager-computed-order.test.ts` 与 `android-surface-cost.test.ts` 分别防止无上限行内 `<Each>`、`computed`/`effect` 提前读取后声明变量和未守卫的 Android blur。

构建与自测命令、unsupported 清单、JVM 测试表和未在真机验证的项目见
[`android/README.md`](./android/README.md)。

## Web Parity Modules Added in NSH

| 模块 | 职责 |
| --- | --- |
| `usage-ring-core.ts` / `usage-ring-grid.tsx` | 与 Web `UsageRingGrid` 对齐的 34pt SVG 环图、每账号最多两个主环、溢出窗口行和重置汇总。会话用量弹层与桌面顶栏速率限制弹层（`DesktopServicesPopover`）共用 `usage-insights-cache.ts` 的单一按 Host 分区 SWR 配额缓存与订阅总线（远程项目会话按 `(connection, remote)` 独立隔离），保留 Host 的账号索引、供应商顺序和隐藏设置，账号之间使用随主题变化的 0.5pt 淡分割线。首屏立即展示共享缓存并在 10 秒内存新鲜期内跳过重复请求，全量或单账号 Magpie 刷新即时合并并广播至用量大面板、设置页与会话弹层；部分读取失败时保留已有用量，诊断文本仅留在数据状态。设置用量页仍提供详细状态。 |
| `usage-insights-core.ts` / `usage-insights.tsx` / `usage-insights-cache.ts` | 移动端独立「用量与套餐」页面与桌面端 `DesktopUsageView` 共用的控制器及端侧 SWR 缓存。由单一 `createUsageInsightsController` 持有 `GET /api/usage/analytics` 统计与接入共享 `createHostUsageQuotaCache` 的 `createSettingsUsage` 套餐额度（磁盘持久化仅作首屏 seed 不计入 fresh，内存 10 秒 SWR 新鲜期与实时订阅广播跨桌面 Services 弹层、用量大面板、会话信息半浮层与设置页统一收口，授权退役时同步清理内存与磁盘记录），提供「用量统计 | 套餐额度」分段切换、24h/7d/30d/90d 筛选、USD/CNY 切换、模型与项目排行、18 周热力图，以及按剩余比例升序的双轨套餐进度条与重置倒计时；刷新失败保留上一份快照，且遵循 Android 零模糊/零连续圆角约束。 |
| `chat-models-helpers.ts` | 在保留三导入隔离的前提下，通过 `pickerModels` 过滤已屏蔽的 `'opencode'`（保留 `'opencode-go'`），并对齐 `liftSelectedProvider`、`rankPickerSearchEntries` 与多词/解码 ID 匹配（`chat-models.tsx`、`features-model-picker.tsx`） |
| `projects-worktree-branches.ts` / `projects-worktree-form.ts` | 复用共享 `rankBranchesForQuery`，补齐多词、子序列缩写、`currentBranch` 与 `branchRecency` 排序 |
| `transcript-search.ts` / `transcript-search-bar.tsx` | 对话内搜索（`chat-header.tsx` 菜单 `search` 与 `mod+f`/`escape` 快捷键）：按时间顺序遍历已加载消息、保持倒序 `<List>` `scrollToIndex` 行映射、聚焦高亮与循环上下条导航 |
| `mobile-init-model.ts` + `ios/RuntimeBridge.swift` / `ios/QRScanner.swift` | 对齐 Relay 配对 pre-redeem `/health` 403 门控与带小数秒 ISO-8601 `expiresAt` 校验、`dedupeKey`/实版本号、全局 SSE 401/403 停重试（`authExpired`）与指数退避重置、区分冷启动 splash / 无 Tab 欢迎页 / 离线 / 配对失效横幅，以及二维码取消/无权限映射与粘贴入口 |
| `mobile-welcome.tsx` / `native-startup.tsx` | 初始化视图：iOS／Android 系统开屏、授权缓存清理、已保存实例连接和网络恢复共用整窗正中的 120×120pt/dp Logo 画布。连接文案与恢复操作从中线下 84pt/dp 开始布局。加载 Logo 只动画透明度，和三个状态点一起尊重减少动画及前台生命周期。恢复页停止动画。欢迎页及连接历史的配对链接、密码和重命名表单分别用同一按钮/键盘提交处理。连接阶段和传输仍由既有 owner 决定。 |

初始化以当前手机 `MobileApp.tsx`、`MobileConnectionWelcome.tsx` 和 `mobile-welcome.css` 为对照。`mobile-welcome-art.tsx` 使用单一原生 Shader：固定 14pt 点阵，两个高亮遮罩复用 Web 4.2s 的位置/尺寸关键帧，另有独立的 2.4s、0.6→1→0.6 透明度周期。Logo 和背景光晕静止，两个周期共用原生时钟，无 JS 逐帧更新。欢迎路由不可见、弹层/历史覆盖、扫码、后台时暂停；减少动态效果时使用首个遮罩位置和完整高亮。`mobile-welcome.test.ts` 在 Node VM 执行实际 TSX，覆盖这些暂停条件和回调，不证明 UIKit 绘制。

NSH headless 已测 402×874 的 Logo／状态位置、恢复返回欢迎页、首屏内容垂直顺序、更多选项及键盘提交。点阵实测有 386×359（402×874 视口）与 359×200（375×667 视口）两种着色层框；同一版观察到原生层暂停和恢复、Logo 位置不随时钟变化、历史页按钮及系统返回都回到欢迎页。系统启动画面衔接、点阵 UIKit 像素和暂停续播、真实边缘手势、Sheet 高度/软键盘、以及 Host／Keychain／相机恢复仍待设备验证。

欢迎历史页不是 NavStack 路由，由欢迎页持有全屏 `Overlay`（与 Web 的 `MobileWindowMotion` 同层级）。单一原生进度控制横向位移、页面透明度及遮罩透明度；普通进退为 200ms、`cubic-bezier(0.32, 0.72, 0, 1)`。Web 的手势不是 UIKit 边缘 pop：可在页面内向右拖，超过 8pt 横向意图后接管；释放用 10% 宽度（限定 40–64pt）或 12pt 加 0.65pt/ms 的甩动阈值判定，按剩余距离续动（至少 80ms），取消回到原位。减少动态效果跳过补间。退场完成前隐藏并锁住下层欢迎控件；菜单先消费后退，选项 Sheet 从「连接历史」进入时等实际 `onClose`，欢迎页被覆盖或退役后废弃旧动效完成。头部返回、叠层后退及手势共享同一关闭逻辑。

欢迎页和历史页共用欢迎入口专用底部 `Overlay`，承载链接、密码、重命名、删除和配对过期表单。按移动 Web 的 `MobileResizableSheet fitContent`、`MobileWindowMotion` 与同设备截图校正：手机宽度贴边、16pt 顶角、内容定高，宽屏最大 512pt；空表单按 25pt 横向内边距、42pt 输入、48pt 连接按钮和 52pt 历史行布局。正文允许自然折行。向下拖正文只能从滚动顶部开始，输入触摸保留给输入框；手柄支持扩展／收起与下拖关闭，复用 Web 的高度吸附判定。所有关闭入口都受忙态限制。软键盘由 `env(keyboard-inset-height)` 抬升容器，内层只缩滚动区；聚焦字段在空间缩小时就近滚入可视区。下层在退场完成前保持不可操作、对辅助技术隐藏；弹层挂载后将无障碍焦点移到标题，退出后回到来源按钮或历史页。

连接历史使用透明的 iOS 系统导航栏。已保存设备的连接失败按连接 ID 暂存，首页最近设备与历史行共用右侧错误标记，图标为红色实心圆内嵌白色感叹号。点按感叹号打开锚定提示，点击设备行或首页继续按钮可重连。重试和删除清除对应设备的旧错误。扫码、链接及密码表单的错误提示使用普通前景色。

首屏 `canScanQr` 使用已有原生能力 owner 提供的布尔值；未注入时维持既有扫码入口。不可扫码时，首屏没有历史实例就把「使用连接链接」作为主按钮，历史页和过期配对只保留链接入口。暗色简中无扫码使用实机基线校正 48pt 主按钮、正文和次按钮字号及间距；实际 UIKit 字形与视觉位置仍需用同设备复拍验证。

`mobile-welcome-engine.test.ts` 使用真实 NSH headless：402×874 下简中无扫码主按钮为 x28/w346/h48；挂载跟踪证实位移 402→0 与透明度绑定同一进度，完整进退 200ms，10pt 拖动取消续动 80ms，90pt 释放续动约 155ms。覆盖后退优先关闭菜单、表单关闭、Sheet 退出后打开历史、路由覆盖退役及连接按钮防重复。设备的 VoiceOver、滚动和横拖争抢、软键盘、逐帧视觉仍未签收。

选项弹层的 headless 验证覆盖 402×874 贴边、短视口安全区与滚动、横屏居中、手柄吸附、短拖回弹、正文下拖、输入拖动隔离、忙态、外点和退役；跟踪确认选项退出完成后才启动历史入场，并记录无障碍聚焦命令。VM 测试验证键盘 inset 接线，以及空间缩小时只滚入仍聚焦的输入。简中字体折行、软键盘实际避让／收起和 VoiceOver 焦点仍以同设备 UIKit 复拍为准。

同设备 UIKit 已确认贴边、折行和软键盘基本对齐。`serve-sim /ax` 转发系统 AX 的 label/identifier，且在缺少 identifier 时用树路径填 `id`；NSH 将 Input 的 TSX label/testID 写在外容器，聚焦后 AX 暴露的内层 `UITextField` 因此可能缺两项。iOS 链接输入用已有 metadata owner 给实际 `UITextField` 设置同一国际化名称及每次挂载唯一的编辑器 identifier；原 Input testID 保持用于 NSH 容器。Headless 覆盖深浅色布局及标题聚焦 → 关闭时输入失焦 → 退场完成还焦到入口；修复后 UIKit AX 导出和 VoiceOver 实际播报待同设备复测。
