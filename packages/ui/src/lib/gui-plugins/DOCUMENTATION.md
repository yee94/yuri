# GUI plugin window host

本模块承载 OpenCode GUI 插件的**窗口兼容子集**，本地 Electron 窗口另接原生 `main + IPC`。使用官方 `@opencode/plugin` **2.2.0** 契约，读取 npm 包 `./gui-experimental` 指向的预构建单文件 CommonJS；插件不需要 Yuri 专用入口，也不改写第三方 bundle。

## 所有权与运行时

- `bundle.ts` 提供允许的共享模块并求值标准 CJS。SDK、Solid、Solid store/web 与 Effect 使用宿主同一实例，不能把它们重新打进插件。
- `host.ts` 负责插件 owner/context、注册表、Contract、生命周期、窗口贡献、会话与布局桥接；`GuiPluginsProvider.tsx` 管理加载与启停，`react.ts` 提供轻量 React context，`components/gui-plugins` 负责界面和 Solid 容器。
- 能力代理属于宿主内部实现，`screen` 使用运行时私有字段，不进入宿主对象的属性枚举。React 开发模式的性能元数据会递归检查组件 props；不能让这类检查读取能力代理并抛出 `screen.$$typeof`，否则会中断整个 React 提交、表现为 URL/Store 已变但界面不更新。插件通过官方 context/PanelProps 访问 screen 的方式不变，真正访问未支持能力仍明确报错。
- React inventory 保留官方 `source`，插件设置按来源关联 GUI 能力，不按 GUI id 猜 npm 包名。commands/menuItems 与 panels/settings 一样携带显式 `pluginId`，以便详情只展示当前插件自己的贡献；停用后仍保留来源与 GUI 标识。
- `files.ts` 负责会话工作区文件读取与变更观察；`storage.ts` 和 `preferences.ts` 负责插件持久状态及 GUI 启用偏好。
- `preferences.ts` 的显式 runtime 键生成只依赖 `instanceScopedStorageKey.ts`，不初始化浏览器 storage/bootstrap；浏览器 `instanceScopedStorage.ts` 复用同一编码并继续拥有默认 runtime、迁移与实际存储读写。
- `file-icons.ts` 负责窗口级文件扩展名图标索引、SVG 资源校验和独立订阅，不依赖 host snapshot。
- `work-status.ts` 负责 `yuri.work-status` 注册目录和每次挂载的只读响应式数据；独立订阅不跟随窗口 session/layout snapshot，渲染仍复用 host.mount。
- Web、Electron、VS Code 聊天窗口、hosted/mobile 使用同一个窗口 host。嵌入会话和独立 Agent Manager 不重复加载宿主。只有新版 Electron 的本地实例主 frame 可以申请 native lease；其他运行时、远程/Relay 实例及旧 shell 保持 `app.platform: web`、`desktop: undefined`。获得 lease 后为 `app.platform: desktop`，提供 `desktop.os`（其他 desktop 方法仍明确 unsupported）。若部署的 CSP 禁止 CJS 求值，插件状态显示求值失败，不能绕过 CSP。
- `native.ts` 负责窗口 IPC codec、响应式 state/live、事件与取消；`native-types.ts` 定义 preload 消息契约。`main-modules.mjs` 仅导出 main 进程使用的固定 ABI 共享模块映射，由 Electron 打包；原生求值、可信代码获取、调用授权与生命周期归 `packages/electron/gui-plugin-host.mjs`，不能导入 renderer bundle。
- `view-export.ts` 将当前客户端容器的两个 GSAPI 发布为宿主保留的 `yuri.exportPDF`、`yuri.exportLongImage` Contract。实现与跨端传输归 `lib/view-export`；通过 `RuntimeAPIs.viewExport` 注入，不改 `ctx.client`、官方 OpenAPI 或插件 main/IPC。
- `toast.ts` 实现官方窗口 `ctx.toast` 的纯文本子集；Provider 注入现有全局 Sonner，不创建插件容器、远端调用或 OS 通知。
- `save.ts` 实现官方 `ctx.system.save` 的客户端文件保存：Capacitor iOS/Android 复用 `YuriMedia.saveFile` 系统文件选择器，按 UTF-8 编码，限制 32 MiB，确认保存后返回 true、取消返回 false、失败拒绝；缺少原生实现明确 unsupported。Web/hosted mobile/Electron/VS Code 保留浏览器下载，不访问连接 Host 的文件路径。这不开放插件 main/IPC，也不依赖 LAN/Relay。
- 独立原生 GUI document 可在 host 构造时注入 `system` 和 `toasts(ownerSignal)`，将官方窗口 API 接到当前客户端设备边界；缺省仍使用上述 Web/Capacitor 实现。该注入不改变官方 client、插件 options 或 native main/IPC 权限。NSH 的 main-frame scope、资源 resolver、真实 iOS renderer 和装配/验收边界见 `packages/nsh/GUI-CAPABILITIES-HANDOFF.md`。

官方 npm SDK 2.2.0 没有公开 `gui/host` 导出。Yuri 的受控依赖 patch 只开放 `gui/yuri-host` 内部 context，让 host 与官方 `usePlugin` / `bindPlugin` 共用真实 `PluginContext`、`PanelContext` 和 lifetime。它是**宿主实现细节**，第三方插件始终只 import 官方公开 SDK。升级 SDK 必须重新验证 patch 与单实例 Solid 语义。

GUI 的 client/schema 使用固定 2.2.0 npm alias，与应用现有会话 SDK 分离；`lib/opencode/gui.ts` 保留官方请求、runtime auth、Relay 与取消信号，并拒绝旧 runtime generation 的调用。GUI bundle 的窄传输优化由 Yuri Web/VS Code 代理拥有，不改变官方 SDK 解码后的契约。

Provider 的会话目录来自 `useCurrentSessionEntity(sessionID)` 的匹配会话元数据（live 优先、global active 补充），不读取全局目录选择。冷加载或切换到尚未解析的会话时传入空 session，等待现有同步管线补齐身份；不复用上个会话目录，也不新增独立 lookup。全局项目选择变化不得重绑定当前 host session，真实会话目录迁移则更新文件作用域。

## 首批兼容范围

### 插件外观资源

`appearance.ts` 通过官方自定义 Registry 消费 `yuri.theme` 和 `yuri.branding`，
不增加官方 SDK 字段，也不执行原生插件 main 来应用外观。
`GuiAppearanceProvider` 独立订阅 host-scoped catalog，将主题注册到现有
ThemeSystem，将自动生效的图片供 `YuriLogo` 使用。启用即应用，不提供额外的外观选择设置。

- `yuri.theme`：`{ id, title, variant: 'light' | 'dark', colors?, config? }`；
  colors/config 深合并到该明暗模式的默认主题，通过现有校验及基础文字亮度规则。
  宿主主题 ID 为 `gui:` + `JSON.stringify([pluginId, id])`，不能覆盖内置 ID。
  按当前亮/暗模式覆盖基础主题，不进入主题选择器，也不覆盖持久化的基础主题偏好；
  VS Code 仍跟随编辑器主题，嵌入视图仍跟随父窗口主题。
- `yuri.branding`：`{ id, title, logo?: { svg, lightSvg? }, dockIcon?: { png, lightPng? } }`；
  至少有一项资源，默认/暗色使用 svg/png，亮色可单独提供。Logo 沿用文件图标的
  静态 SVG 校验，以 img data URL 呈现；不替换应用名称、wordmark 或 JS 启动前画面。
  Dock 仅接受 PNG data URL，最多 2 MiB，原生边界验证有效 PNG 与 1–1024 像素边长。
- 资源计数：每插件 16 主题、8 品牌，窗口 128 主题、64 品牌；主题序列化上限
  64 KiB，全部外观序列化上限每插件 8 MiB/窗口 16 MiB。SVG 每张 16 KiB。
  id/title 非空且不超过 128 字符，同注册表/插件内 id 唯一。
- 每类资源（主题按明暗分开、Logo、Dock）分别取最后一个符合条件的贡献：
  服务 global inventory 靠后的插件优先，同插件内靠后的注册优先，不依赖 bundle 到达顺序。
  catalog 按优先级从高到低发布；独立 host 未提供 inventory 顺序时沿用注册顺序。
  插件停用、失败、替换或切服务撤销资源，回退前一插件，再回退用户基础主题/默认品牌。
  不再读写 Logo/Dock 选择偏好，旧键保留但不参与解析。
  外观非法贡献失败只归所属插件。catalog 不订阅 session/layout/stream snapshot；
  无变化不发布，50 次无关会话更新不重新解析/发布外观。
- Dock 使用原有受信 native lease 的窄 `dock-icon` 操作，仅当前 shell 明确返回
  `capabilities.dockIcon` 时自动应用资源。本机 macOS Electron 支持；旧壳、预览版、
  Web、VS Code、hosted/Capacitor mobile、远端/Relay 不取得本机 Dock 权限。
  PNG 不是代码或文件路径，不开放新 Node 权限。应用失败归属对应插件并撤销其资源；
  租约释放在主进程兜底恢复图标。没有新增错误弹窗或独立外观设置。
- 官方 `Style` 注入加 `data-yuri-plugin-style` 标记；CSSVariableGenerator 每次
  将基础主题变量插在这些覆盖样式之前，不让切主题反转优先级。CSS 的 selector
  specificity/important 规则仍生效；GUI 不是 CSS/JS 沙箱。

完整作者参考随内置 skill 发布在
`packages/web/server/lib/gui-customization/skill/`，包括外观、Runmark 全局页、
Eficy 特殊后缀预览和导出示例。这里不内置示例插件产物。

### Yuri 全局主内容页面

官方没有全局页面注册点。`Registry.define<GuiPage>('yuri.page')` 与
`Contract.define<GuiPagesAPI, 'yuri.pages'>('yuri.pages')` 是明确的 Yuri 补充契约，
仍使用官方 add/use，不增加 SDK 字段。Page 为 `{ id, title, icon?, render() }`，
render 返回 Solid JSX/HTMLElement；Pages 为 `open(本插件页面id): boolean`、
`current(): 本插件当前页面id | undefined`。不能打开其他插件的页面或覆盖宿主 Contract。

这里只新增 placement：`GuiPluginMount(kind='page')` 和文件后缀/Eficy 的 panel、
settings 共用 host.mount、PluginContext、Solid owner、options、错误归属和清理。
React 只拥有空容器；插件可返回 iframe，也可自行渲染 DOM。无会话也可用，
普通会话变动和无关 React 更新不重挂，只有选中页面、host、所属 revision 变化才重挂。
关闭、停用、替换、切 runtime 释放 owner 与插件监听。全局容器沉浸式铺满，
没有宿主标题、返回按钮、加载状态或重试按钮；渲染失败时复用文件/Eficy 的
`FilePreviewError` 居中 SVG 与文字兜底，详细诊断仍在插件设置中，
不会回退外部浏览器。`/plugins/$pluginId/$pageId` 只包含身份，不包含配置。
桌面/Web 桌面布局和 VS Code 保留上述全局 placement。新版 Capacitor 通过
Projects 顶部“应用”打开图标卡片列表，并在共享手机 Sheet 中挂载同一个页面。
卡片只来自真实 `yuri.page` 注册；入口按已启用 GUI 插件显示，加载期间在 Sheet 内提示。多个插件相同页面 ID
按完整 host key 区分；无图标或未知图标沿用 window 回退。其他 root header 不重复放入口。
普通 hosted mobile 的全局页仍为 unsupported，`yuri.pages` 在网络未就绪时 inactive。

### Capacitor 网络生命周期

HTML、插件与 Electron Browser 的鉴权、ready 校验、心跳和通道清理由
`../gui-network/channel.ts` 统一承载；`HtmlNetworkBoundary` 统一执行前等待、
失败重试和先卸载内容再释放的生命周期。这里的移动端适配器仅保留原生桥、
按需连接、退避与流控；Electron 的独立 partition/SOCKS 适配归桌面 shell。

**增量原则：应用自身网络保持原路。** 启动、同步、发消息、扫码配对新设备等都不经过
插件网关；`mobile-main.tsx` 不再预装代理。只有挂载中的插件视图（`GuiPluginMount` 的
page/panel/settings）和内置 HTML 预览（特定后缀文件、`localhost` 链接 Sheet）通过
`MobileHtmlNetworkBoundary` 持有 `acquireMobileHtmlNetwork` 租约，此时才走 Relay。

目标是**可达性**：插件视图在手机上看到的网络与 Host 一致（Host 本机、Host 内网与公网
均从 Host 发起）。它不是插件沙箱，也不承诺零旁路。

网关按需存在：租约打开时 `prepare` 绑定 loopback SOCKS 监听，`start` 把 WebView 代理指向它；
`stop`（最后一个 owner 释放）恢复原代理配置并关闭监听，没有插件视图时不占用 socket。插件加载、CJS 求值和 setup 走原路，
不等待租约；setup 期间的插件请求同样走原路。插件 Relay 通道在第一条插件 TCP 连接时才
建立，空闲 60 秒后关闭。内置 HTML 需要握手返回的 Host HTTP origin，所以显式
`connect()`，失败时显示重试；插件视图只路由出口，不等待握手。缺少新版原生桥、
iOS 17+ 代理能力或已配对 Relay 时，对应视图显示错误与重试，不影响应用其他功能。

**租约期间 Yuri 自身连接也不进入插件出口。** `start` 携带 `direct` 目标：当前 Relay
服务器、当前 runtime 地址和已保存的 LAN 候选。这些主机在 WebView 代理层排除
（iOS `excludedDomains`、Android `addBypassRule`），网关内再按 host:port 兜底直连。

插件通道断开只关闭在途插件连接并通知 owner，不 dispose 插件、不结束租约；下一条连接以
指数退避（1s 起、30s 封顶）重连，成功后清零。视图先移除内容再释放，最后一个 owner
才结束插件出口。iOS 挂起会作废 loopback 监听，Android accept 循环异常也会结束监听；
两端都会重新绑定，并把仍在租约中的代理指向新端口，回到前台不需要重启应用。
并发 acquire 等待上次 release，旧 generation 的回调丢弃；打开失败的租约不被后续 owner
共享。页面被权威移除会关闭，所属插件失败则保留错误页；其他插件的失败不阻碍关闭已移除页面。

Projects 的「应用」入口在权威 inventory 有已启用 GUI 插件时立即显示，不等插件加载；
点开后在 Sheet 内显示加载、失败重试或暂无应用。卡片仍只来自真实 `yuri.page` 注册。

`mobile-network-wire.ts` 将**同一配对 Relay 的独立连接**交给原生 URLSession /
OkHttp；加密仍由既有 TS tunnel client 完成。插件的 HTTP(S)/WS(S) 路径为
loopback SOCKS → 插件 Relay 通道 → Host TCP 出口；Yuri 自身目标按上文直连。
Android 流 ID 按 `Integer`/`Long` 两种 JSON 数字读取（Capacitor `getLong` 不接受
`Integer`，曾导致打开确认被拒、约 23 秒一轮重试）。
32 流、16 KiB 分块和 128 KiB/流 credit 限制在途字节，写入完成后才归还 credit。

当前复用主 WebView：iOS 同 website data store、Android 同进程的其他 WebView
请求也会受代理影响。iOS 26.5 模拟器的冷/预热 `localhost` 均通过，包括租约
释放后的联网恢复；`127.0.0.1` 和 `[::1]` 四个用例仍旁路。创建前配置不可达代理的
全新 nonpersistent WebView 也复现回环 IP 直连；真机行为未验证。
网络握手 ready 不代表所有浏览器请求已经切到代理。
内置 loopback 链接经 Host preview proxy 改写后的三个预热原生用例已通过；它只覆盖
该入口，不能外推为任意插件直接访问 IP 也已修复。共享 HTML owner 和 URL 续期见
`../preview/DOCUMENTATION.md`。
尚未实现独立插件 WebView/Android 进程；WebRTC/UDP、原生
联网、外部浏览器和代理安装前的连接不在强制覆盖范围。因此这不是“所有协议零旁路”
的完成证明。真实 iOS 网络探针与完整边界见
`packages/web/server/lib/gui-network/DOCUMENTATION.md`。

options 只在所属插件 context 的内存中，不进入页面 snapshot/URL/持久缓存。
同文档第三方 JS 不是安全沙箱；iframe 的认证、来源校验和跨域策略由插件拥有，
宿主不读取其他插件的 AK，不拦截 openExternal，不伪造全局 Cookie。

支持下面的窗口能力子集，不等于官方 Desktop API 全兼容：

| 能力 | 首批边界 |
| --- | --- |
| Command | 命令面板、插件管理页与窗口快捷键执行；hidden 命令保留快捷键与 `ctx.commands.run`。slash autocomplete 暂不支持 |
| TitlebarItem | 全局窗口入口，不依赖当前会话；支持响应式 label/title/icon/busy/pressed、点击与仅展示状态 |
| LinkHandler | 匹配、存在性与打开；交给会话文件/layout 管理 |
| Panel | `list/render`、标签与 session side/mobile 面板；保持 session/tab getter 响应性 |
| Style | 生命周期内注入并清理 CSS |
| SettingsPage | 独立设置页；宿主设置页的 `page/section` 注入不支持 |
| MenuItem | 仅 `session.panel`，不支持 server 菜单 |
| Registry / Contract | 窗口注册、提供、消费与撤销；跨插件组件用 `bindPlugin` |
| `yuri.file-icon` | 使用官方自定义 Registry 声明文件类型图标，按扩展名供文件树和标签页消费 |
| i18n / store | 声明式翻译、schema codec、持久状态和重载保留的 memory，按 transport/plugin 边界隔离；暂不支持 `from` 迁移和跨窗口实时同步 |
| sessions / files / layout | 已实现的当前会话、文件和面板操作；不推定所有 Host API 成员可用 |
| RPC | 通过当前连接服务的官方 client 调用服务端插件契约 |
| toast | 官方 `ctx.toast.show`，当前客户端的全局提示；支持纯文本、default/success/error/loading、duration/persistent 和 dismiss，icon/actions 明确 unsupported |

### 命令快捷键

官方 `Command.bind` 是默认绑定；`mod` 在 macOS Electron 对应 Command，其他平台
对应 Ctrl，继续复用共享 matcher 的浏览器差异。Yuri 在同一 Command 对象上提供
可选有限数值 `priority`，类型为 `Gui.Command & { priority?: number }`，不修改 SDK、
不要求另一份命令注册。缺省为 0，可为负数；内置默认动作同为 0。

- 用户在快捷键设置中显式保存的绑定优先于所有开发者 priority。其次 priority 大者
  优先；同分内置默认动作优先；插件同分按稳定命令身份排序，不依赖 bundle 到达顺序。
  插件可用正数覆盖内置默认动作，但不能绕过文本编辑器已消费事件、IME、终端、
  已开始的 leader chord 或 Escape 中断等既有交互所有权。
  Electron 的 Cmd+Q 双按退出保护仍由 shell 保留，不能被插件 priority 覆盖。
- `hidden` 仅隐藏命令面板条目，不禁用键位。无 `bind` 的命令也可由用户分配。
  `enabled:false`、失败、撤销、卸载、revision 替换和切 runtime 撤销旧命令；
  执行时重新按 plugin/local command ID 检查当前实例，不调用快照里的过期闭包。
- 保留官方 `scope` 焦点 CSS selector 与 `editable:true`。无 Ctrl/Command/Alt 的
  绑定默认让位于输入框；显式 editable 才可接管。非法 selector/priority 失败只归所属插件。
  `run()` 同步返回 false 放行按键；Promise 视为已接受，异步失败沿用插件失败路径。
  按住按键不会重复执行命令。普通 DOM 按钮/输入框可先消费事件。
- `getCommandShortcuts()` 发布独立不可变元数据，含 hidden、不含 disabled；无关 session
  变动保留引用。React 只订阅 host 身份和这个稳定快照，按键路径只查预编译 key bucket。
  bucket 包含实际修饰键，因此输入普通 `p` 不扫描绑定到 `mod+p` 的命令。
  无可用插件命令时不编译命令表；无原生绑定时不安装额外焦点监听、不发送菜单 claim。
  原生未声明绑定的窗口按键也不解析、不调用菜单 API；解绑后恢复同一空闲路径。
  原有 palette snapshot、静默预加载与命令错误归属不变，不因快捷键触发额外下载或轮询。
- 持久化设置键为 `gui-plugin:` + `JSON.stringify([pluginId, localCommandId])`，
  不与内置动作混名，也不受 ID 中句点/冒号影响；使用已有 shortcutOverrides。
  设置页可覆盖、解除绑定、恢复默认，确认覆盖时清理全部冲突动作及其默认 aliases。
- Web、Electron、VS Code、hosted/Capacitor mobile 的真实 DOM 硬件键盘事件共用此分发；
  浏览器/编辑器/OS 在送达页面前保留的按键不能被插件保证覆盖。原生 iOS 输入控件、
  跨域 iframe、Electron webview 与操作系统全局快捷键不在窗口 DOM 分发范围。
  Electron 原生菜单让位由 shell 的按窗口窄桥实现，需要新版安装包；不是原生插件 main 权限。
  `ctx.keybinds` 和 slash autocomplete 仍不在本次支持范围。
- NSH 原生桌面（`packages/nsh`）没有常驻的 GUI host：插件运行在隐藏 WebView 文档里。目录探测文档把
  `getCommandShortcuts()` 的可序列化子集随 catalog 回传，原生壳用同一 `gui-plugin:` 键读取 `shortcutOverrides`，
  按上述排序（用户保存 > priority > 内置默认 > 稳定 ID）解析后绑定到 NSH keymap，并让出被更高优先级插件命令占用的内置组合；
  触发时用短生命周期的 `command` 意图文档加载该插件并调用 `runShortcutCommand`。带 `scope`（DOM 焦点选择器）的命令不绑定，
  终端聚焦、模态打开、leader chord 进行中、`mod+q` 退出保护均不触发。NSH 移动端（iOS/Android）没有窗口级快捷键概念，不处理。

本地 Electron 支持 `main`、`ctx.main(Ipc)`、`ctx.use(Ipc)`、schema 编解码、每窗口 state/events、调用取消及 `os` 限制；其他运行时仍拒绝 native IPC、main-only 和带 `os` 限制的定义。未支持 `WebContentsView`/embeds、server sources、slots、原生菜单及其他未实现 Host API。访问未支持能力必须产生可见错误，不能用空对象或成功 no-op 冒充支持。

`TitlebarItem` 通过 snapshot 的 `titlebarItems` 交给 React 叶子入口，不挂载 Solid 视图，不主动请求加载，也不增加网络/轮询。注册顺序保持不变，内部 key 按插件 ID 与 item ID 元组编码，避免跨插件同名或含冒号 ID 的碰撞。`runTitlebarItem` 在点击时读取最新贡献并检查 busy 与插件生命周期；撤销、失败、替换、停用和切 runtime 清除旧入口。无会话时仍可运行；无 `run` 时仅展示状态。locale 和 Solid accessor/getter 更新字段，不因普通会话切换重跑注册 accessor。

Yuri 在同一个 `TitlebarItem.icon` 字符串上扩展原始 SVG、SVG Data URI（百分号编码/Base64）及 PNG/JPEG/GIF/WebP/AVIF/ICO Base64 Data URI，内置名称和别名保持兼容；不新增 Registry 或资源引用。`titlebar-icon.ts` 在发布 snapshot 前统一规范化，输入最多 2 MiB 字符，SVG 复用 `validateGuiSvg` 的 16 KiB UTF-8 静态校验；图片非法只清除该 icon，不使插件或其他贡献失败。React 用 `img` 渲染自包含图片，加载失败保留入口文字，变更图片字符串可重试。外部 URL、本地路径和裸 Base64 不作为图片加载；所有共享 UI 运行时使用同一逻辑，无网络和原生权限变化。上游 SDK 仍是 `IconName`，该图片字符串能力仅属于 Yuri；内置 skill 说明窄字段类型断言与可移植性边界。

入口不扩大权限：本地 Electron 插件复用既有 main/IPC lease，Web、VS Code、hosted/Capacitor mobile 和远程窗口仅支持窗口动作；调用 native IPC 仍明确 unsupported。需要本机配置或 Electron shell 的插件应自行处理拒绝，不能由宿主推测 URL 或绕过 native gate。

原生主进程自行从进程内后端的权威 OpenCode client 读取全局 inventory/bundle；窗口只能提交 id/revision，不能提交代码、options、服务地址或凭证。revision 必须匹配，窗口随后运行 main 返回的同一 bundle。插件 main 每个 revision 在应用内共享一个实例；每窗口激活有独立 lease，停用/卸载/切服务释放本窗口 lease，最后一个 lease 释放时撤销 IPC、abort 调用并清理 main。导航/销毁由 main 兜底撤销；replacement 会撤销旧 revision 的全部 lease。每次 native 操作验证主 frame、精确本地来源及主进程记录的本地实例身份，远程页面和预览 iframe 无权调用。

代码来源还必须由本机 OpenCode 生命周期证明为 managed child 或官方 shared service，且 endpoint 是 loopback；外接服务、SSH 转发即使是 localhost 也不取得本机 native 执行权。同源 `/api/preview/*`、`/api/fs/*` 页面不是应用文档，不能调用 native GUI。

远端 GUI 的 `setup`、LinkHandler、Panel 和格式预览继续可用。带本地 preload 的文档在加载 window-only bundle **之前**，必须等待 main 确认 `window-only` 限权：撤销本窗口 native leases/调用，并让本机文件、Shell、设置等特权 desktop IPC gate 拒绝后续请求。限权持续至跨文档导航提交，切会话、hash/path 同文档导航和重新申请 lease 均不能恢复权限；切回 native 能力须重新加载应用文档。图片缓存、虚拟资源流与预览 gateway 属于独立的前端展示能力，不受插件原生降权影响；只允许经过来源、应用路由及当前主 frame 校验的客户端应用文档调用，继续执行资源归属和容量限制，不开放本机路径、凭证或插件 main。图片和 `.eficy` 等前端格式预览必须保持可用；真正的远程页面和预览 iframe 不因此取得本地桥接能力。真正的远程页面没有本地 GUI bridge，保持 window-only。窗口插件仍不是独立 JS 沙箱；不能在同一文档混合远端窗口代码与本机原生插件权限。独立的本地可信插件访问远端数据通道尚未开放，不能通过移除 Relay 判断来实现。

内置实例切换不等于插件原生权限：window-only 应用文档可提交由 main 校验的已保存 Host/endpoint 身份，并通过既有直连/Relay 切换。SSH、设置写入仍在独立的本机实例管理窗口处理；该入口只打开固定的本机设置路由，不向原文档返回本机凭证。返回本机时执行完整文档导航，不在原文档解除限权。实例切换器与远端设置页不再持续发起必然被拒绝的本机 SSH 查询；远端设备列表和配对继续使用当前 Host 的 API。

### 原生拒绝错误契约

错误目录为 `native-errors.json`。main 的 IPC 返回 `{ ok: true, value }` 或 `{ ok: false, error: { code, message } }`；preload 只转发可序列化结果，`requestNativeGui` 在窗口重建 `GuiPluginError`，保证 `error.code` 不被 Electron/contextBridge 丢掉。日志记录同一 code，不记录调用参数、schema 原值、上游响应或凭证。未知异常归 `GUI_PLUGIN_FAILED`。窗口 host 的未捕获原生错误还在 snapshot 保留 `errorCode`。

| code | 消费方式 |
| --- | --- |
| `GUI_PLUGIN_UNTRUSTED_SOURCE` / `GUI_PLUGIN_FORBIDDEN` | 不自动重试原生调用，使用窗口/服务端方案 |
| `GUI_PLUGIN_DOCUMENT_RESTRICTED` | 本文档保持 window-only；恢复 native 须重载 |
| `GUI_PLUGIN_UNSUPPORTED` | 当前运行时无此能力；保留预览，隐藏原生动作或提供服务端动作 |
| `GUI_PLUGIN_LEASE_EXPIRED` / `GUI_PLUGIN_REVISION_MISMATCH` | 丢弃旧 client，由宿主重新激活/刷新 |
| `GUI_PLUGIN_UNAVAILABLE` | 服务/提供者未就绪，可在恢复后重试 |
| `GUI_PLUGIN_INVALID_REQUEST` / `GUI_PLUGIN_UNKNOWN_METHOD` / `GUI_PLUGIN_INVALID_INPUT` / `GUI_PLUGIN_INVALID_OUTPUT` | 契约错误，修正请求或插件实现 |
| `GUI_PLUGIN_ABORTED` | 用户取消或生命周期结束，停止本次操作 |
| `GUI_PLUGIN_FAILED` | 未分类执行失败，显示失败并保留用户操作上下文 |

插件不需要 import Yuri 模块，直接检查标准 `ctx.main(...)` 调用的异常属性：

```ts
try {
  await exporter.pdf(input)
} catch (error) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  if (code === 'GUI_PLUGIN_UNSUPPORTED' || code === 'GUI_PLUGIN_DOCUMENT_RESTRICTED') {
    // Keep the report visible and offer the plugin's server-side export, if available.
    return
  }
  if (code === 'GUI_PLUGIN_ABORTED') return
  throw error
}
```

原生 acquire 的读取/求值失败保留已有实例；main setup 失败清理已注册的资源并向插件管理器报错。异步结果经过 document/lease 与 runtime transport 检查，旧实例不能覆盖新实例。main cleanup 支持异步且等待最多 3 秒；插件直接创建的 BrowserWindow、Node 资源仍需用 `ctx.onCleanup` 或返回 cleanup 管理。

卸载可以发生在 inventory 与 bundle 两次读取之间。inventory 确认插件不再 active，或 bundle 接口对当前插件明确返回 `PluginNotFoundError` 时，main 撤销该插件旧实例及 leases，acquire 正常返回 `null`（没有可激活的实例），不记录原生操作失败。窗口收到 `null` 后刷新 inventory，由权威列表卸载对应 GUI。其他读取/网络/求值失败仍保留上次实例。自动加载、刷新和卸载期间的错误保持静默，诊断保留在 Provider inventory/error 与插件设置中，不发送全局 toast；插件主动调用 `ctx.toast` 的能力不变。

原生会话区分窗口主动释放与 main 的 `ended` 撤销通知：前者只发送一次 `release`，后者只终止本地调用、订阅和 token，不向已经失效的 lease 再发 `release/cancel`。单次调用的用户取消仍发送 `cancel`；整条 lease 结束时由 main 的释放流程取消其全部调用。

PDF/长图现在另有两个独立的容器 GSAPI，使用官方 `Contract.define` / `ctx.use` 获取 `yuri.exportPDF` 与 `yuri.exportLongImage`，不增加 `ctx` 字段，不合并为 `format` 参数。两个能力分别探测和激活；pending/未支持/失败时不展示对应动作。`yuri` 及其子 namespace 为宿主保留，普通插件不能覆盖；错误 token kind 也不能绕过保留契约。

这两个能力属于**当前客户端设备**：新版 Electron、iOS、Android 可以在连接本地、远端或 Relay 时使用。它们只接收有界的静态导出快照，经过容器渲染与系统保存，不执行插件 main、不接收宿主文件路径，且不恢复 window-only 文档的其他原生权限。普通浏览器、hosted mobile、VS Code 与缺少原生实现的旧壳明确不支持。完整输入、进度、取消和平台契约见 [`../view-export/DOCUMENTATION.md`](../view-export/DOCUMENTATION.md)。插件原有标准 main/IPC 仍按前述严格权限规则工作。

宿主按插件生命周期绑定导出任务，卸载/替换/切服务会取消；面板调用者通过 `options.signal` 绑定自身视图生命周期。能力探测在首次使用时进行，每个 host 只探测一次，无轮询，后续无关 render/session 更新不重新探测。探测失败或运行时明确返回 `EXPORT_UNSUPPORTED` 时，对应能力保持 inactive；内容校验、渲染和保存错误继续允许重试，不导致报告预览失败。宿主不注入 Eficy 按钮，入口与进度交互仍由独立插件拥有。

`FileViewer` 注册明确报 unsupported；自定义后缀使用 `LinkHandler + Panel`。文件树结构扩展、composer、宿主设置分区、原生文件动作和完整 Desktop tabs/layout 语义不在首批范围。文件预览按 `PanelTab.file` 的规范化完整路径匹配，直接挂载到已有文件标签页/手机文件详情中，支持切回源码；只有没有内联文件视图承载的独立面板和设置页使用 Dialog/手机 Sheet，不复刻拖拽分屏和最近关闭恢复。

可见文件视图在调用 LinkHandler 前通过 `registerFileView` 申请引用计数的展示 lease；snapshot 暴露 `file`、`inline` 和 `sessionKey`，根面板不会重复挂载 inline 内容。关闭/切换文件释放 lease，并隐藏旧 active panel，避免它转成弹窗。文件标签页以内联 owner 的可见性观察文件，不依赖另一插件面板是否激活；切到源码时卸载 Solid 内容。

插件主动导航统一使用官方 `ctx.links.open({ href, base, session })`：本地文件先通过 Provider 的文件导航回调进入现有文件标签页，再由 `GuiFileLinkBridge` 注册展示 lease 并调用底层 `host.openLink` 分派 handler；底层分派不再次导航。`base` 是来源文件所在目录，相对路径复用共享路径解析；文件标签页的目录作用域仍来自当前 mounted session 的权威元数据。显式传入非当前 session/server 的引用返回 false，避免把旧会话路径套入当前目录。`file://` 的中文/空格编码、Windows drive 与 UNC 通过消息文件解析器归一化；HTTP/mailto 等非文件链接不进入文件导航。官方 open 保持同步 boolean 接受语义，异步导航失败归属发起插件。

插件 setup、render、异步动作失败应归属对应插件，不阻断其他插件。原生模块占位仅用于让跨进程 CJS 顶层声明可求值，不代表原生能力已实现，也不是代码沙箱。

## 工作状态栏插槽

`Registry.define<GuiWorkStatusContribution>('yuri.work-status')` 接受
`{ id, order?, render(props) }`，供桌面会话状态列 Changes 下方、Todos 上方消费。
这是 Yuri 补充注册表；官方 `Slot` 仍未实现。没有宿主组件库或 `ctx.ui`，
插件通过内置 skill 的 CSS 变量与 SVG 图标参考编写自身 Solid/DOM 内容。

独立 `workStatus` catalog 只在注册贡献变化时发布稳定快照；顺序为 order、
global inventory 顺序、插件内注册顺序，ID 用 plugin/id 元组编码。
Provider 的独立 `GuiPluginHostContext` 只传播 host 身份，不让窗口 snapshot
变化扇出到插槽。Git 汇总由现有状态列计算一次，各插件只接收窄摘要。
改变普通数据/placement 不重挂；改变 render 函数或插件 revision 会重挂，
仅调整 order 保留 DOM。每次撤销后重新注册产生新的 mount generation，避免
React 将撤销/恢复合并成一次提交时留下已经清空的旧容器。

每次 mount 的 session/directory 来自显示该列的调用者，与窗口主会话分离；
project/worktree 使用内置行相同的归属解析。props 包含只读的 session、directory、
runtimeId、project、worktree、git、placement、active、signal。
Remote Project 仍使用当前窗口 inventory 的 GUI 代码、options 与插件 context，
不加载远端 GUI、不改变 `ctx.sessions.current()`、`ctx.client` 或 screen/file。
调用者额外传入捕获的 Host scope；远端 `runtimeId`、session.key 与 server.id
包含 Hub/Host/Location/授权 scope revision，session.id 与 directory 保留原值，
session.location 携带 Hub/Host 及已知 instanceId。授权 scope 替换即撤销旧挂载，
同名会话/目录不能串用。远端引用的 server.client 明确 unsupported，不拿 Hub
client 冒充远端 client；需要 Runmark 等独立服务数据的 widget 使用自身 options
和注入的 session.id。此插槽仅提供只读远端身份与摘要，不新增远端 SDK/文件通道或 native 权限。
Git 未知和缺失行数为 null，非仓库为独立状态；共享 Git store 没有向插槽提供
refresh error，失败后保留最后快照，ready 不代表本次刷新成功。
作用域变化、隐藏、撤销、插件停用/失败/替换及 host 销毁先终止 mount signal，
再释放 Solid owner；两份挂载相互独立，旧 handle 不能把新目录数据写入旧实例。
注册/render 失败沿用插件设置中的诊断，其他插件保持可用。

Web/Electron 的 inline/popover 两种 placement 使用相同内容，包括远程/Relay
连接。移动端、Capacitor 和 VS Code 没有该状态列，因此不挂载；不增加原生权限。
完整字段与直接 CJS 示例见内置 skill `references/work-status.md`。
`work-status.test.tsx` 使用真实 SDK/host/React mount 覆盖排序、双实例、响应式更新、
50 次无关更新、作用域切换和失败清理；`skill-examples.test.ts` 执行发货示例。

生产构建的 Chromium 夹具验证了 20 个插件块与 2000 个保留文本节点下，
60 次同步派发 input 更新不增加插件 render/effect/cleanup，主题切换和
196px/264px 宽度下内容无横向溢出，作用域切换取消旧实例，渲染失败保留其他插件。
该夹具使用真实 React bridge、Solid host 和生产 CSS，但并非完整聊天编辑器或
真实 Electron/Relay 验收。浏览器的帧回调受节流影响，未据此宣称输入到绘制延迟达标。

## 预览操作插槽

官方 SDK 2.2.0 的四个 `Slot` 是窗口/会话级贡献；`session.panel.end` 没有具体预览实例和截图区域。`preview-actions.ts` 因此提供标准 `Contract.define<PreviewActionsAPI, 'yuri.previewActions'>('yuri.previewActions')` / `ctx.use`，不扩展官方 `PanelProps`、不改 SDK。

v1 API 为 `register({ element, capture, render }): () => void`：

- 只能在所属面板的 Solid render/effect owner 中注册。`element` 是当前预览区域（iframe 亦可）；`capture({ signal?, onProgress? })` 返回 Promise `{ html, width, height }`。进度支持 `preparing/capturing/rendering/encoding/saving` 和可选 `completed/total`。
- `render(surface)` 返回插件拥有的 HTMLElement 操作组，采用正常流布局。`surface` 包含该 `element`、生命周期 `signal` 和 `snapshot(options?)`。点击调用 `snapshot` 时才执行 capture；注册不缓存 HTML 或尺寸。iframe 的隔离通信和序列化由插件负责。
- 宿主私有 Solid context 持有本次 mount 的内容容器、操作 target 和插件身份；不按 active tab、路径或全局 DOM 查实例。同一 tab 的两份 mount 也互相隔离。capture 前后验证 region 仍属于内容容器；外部工具栏不进入截图区域。
- 撤销函数幂等；Solid owner 清理、panel unmount、源码切换、插件停用/替换、会话或 runtime 销毁会移除按钮并 abort。快照 await 前后检查取消；插件须把 `surface.signal` 与操作 signal 合并传给后续导出请求，并清理 UI 监听。
- 契约属于当前客户端，不依赖 native lease、服务端或 Relay，普通插件不能覆盖保留 token。PDF/长图仍分别消费原有两个 GSAPI。

独立 Eficy 注册一个下载菜单，宿主将它和源码按钮集中排版。已发布 `@eficy/opencode2-plugin@0.4.2` 未注册时宿主不额外生成下载按钮；新插件在未提供契约的旧宿主保留原有内联入口，只走一种路径。普通 browser 支持插槽，但无导出 GSAPI 时下载入口隐藏。

`host.test.ts` 覆盖真实 SDK 的同 tab 双 mount 隔离、最新内容、卸载和保留契约；React integration 覆盖集中排版、source/文件切换清理。菜单层叠与尺寸仍需浏览器验收。

Chromium 集成夹具已组合真实 Host、React bridge、MobileResizableSheet、独立 modal 和 Eficy CJS/iframe：390px 移动标题行与 PC 浮动区按钮无重叠，菜单能覆盖预览；点击快照保留最新输入且不含工具栏，源码切换清除动作并取消任务，无原生能力时下载入口隐藏。保存端为受控客户端适配器，不代表真实 Relay 网络或 Electron/iOS/Android 系统保存验收。

## 全局 toast

[官方 V2 GUI Toasts](https://opencode.ai/v2/docs/build/plugins/gui#toasts) 和当前 SDK 2.2.0 已定义 `ctx.toast`，因此不新增 `yuri.toast` Contract，也不借用导出契约。

```ts
// Plugin.setup(ctx) 或 usePlugin() 返回的同一个官方 context：
try {
    await saveReport();
} catch (error) {
    ctx.toast.show({
        title: ctx.t('report.saveFailed'),
        description: error instanceof Error ? error.message : String(error),
        variant: 'error',
    });
}

const pending = ctx.toast.show({ title: ctx.t('report.saving'), variant: 'loading', persistent: true });
try { await saveReport(); } finally { pending.dismiss(); }
```

`show({ title: string, description?: string, variant?: 'default' | 'success' | 'error' | 'loading', duration?: number, persistent?: boolean })` 返回 `{ dismiss(): void }`。默认 5000ms，duration 为有限非负毫秒，persistent 忽略超时。相同插件仍显示的相同提示复用 toast，其他插件互不覆盖。内容只以字符串渲染，不接受 HTML/React 节点或透传任意 Sonner options；`icon/actions` 当前明确抛 `GUI_PLUGIN_UNSUPPORTED`，不静默忽略。非法输入抛 `GUI_PLUGIN_INVALID_INPUT`；注入不可用时明确 unsupported。

提示属于插件生命周期，组件卸载不关闭它；插件停用、替换、失败、切服务或 host dispose 会关闭已有提示并撤销旧 show 方法。卸载后调用旧 show 返回无副作用的 dismiss handle。普通插件不能占用 `yuri` namespace。所有共享 UI 端（web、desktop、hosted/Capacitor mobile、VS Code）使用同一窗口提示实现，远端/Relay 不影响能力；`ctx.attention.notify` 系统通知不在本次范围。Host 测试/嵌入通过 `toast` option 注入 `import { toast } from 'sonner'`，不依赖 native lease。

移动端沿用 MobileApp 的 safe-area top-center 全局 Toaster，与文件 Sheet 分离；Sheet 的 inert/aria-hidden 只作用于自身窗口，提示不随下层文件面板隐藏。`toast.test.ts` 覆盖生命周期、跨插件隔离、去重、错误输入、保留 namespace 和 sink 失败隔离；浏览器层叠/可读性需要真实 Sheet 验收，不能由这些单元测试推定。

## 文件类型图标注册

官方 SDK 2.2.0 没有 `FileIcon` 内置注册表。插件通过公开的 `Registry.define<T>('yuri.file-icon')` 声明 Yuri 消费的自定义贡献，仍使用同一个标准 `./gui-experimental` 包，无单独入口；其他宿主没有该 registry consumer 时可以忽略它。

```ts
import { Registry } from '@opencode/plugin/gui';

type FileIcon = { id: string; extensions: readonly string[]; svg: string; lightSvg?: string };
const FileIcon = Registry.define<FileIcon>('yuri.file-icon');
// 在 Plugin.setup(ctx) 中：
ctx.add(FileIcon, {
    id: 'preview', extensions: ['eficy'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M2 2h12v12H2z" fill="#7c8cff"/></svg>',
});
```

后缀忽略大小写和开头一个 `.`，按文件名最后一段后缀精确匹配；允许 1–64 字符的字母、数字、`_+-`（首字符为字母或数字）。显式 `extension` 优先，目录永不覆盖，未知类型返回 undefined 交给既有 FileTypeIcon fallback。深色默认使用 `svg`，浅色优先 `lightSvg`，缺省沿用 `svg`。

每个 SVG 必须是带 SVG namespace 的完整 XML 根元素，UTF-8 不超过 16 KiB。支持静态几何、分组、defs、渐变、clipPath、mask、use 和标题描述；拒绝脚本、事件属性、内联 style、外部引用、DTD/处理指令及非 SVG 形状。引用仅接受本图 `#id`。宿主编码为稳定 `data:image/svg+xml,` 资源供 `img` 使用，不向宿主注入 SVG markup，不接收远程 URL。

每项 id 非空且不超过 128 字符，同插件 id 唯一；每项 1–64 后缀、每插件最多 64 项、每窗口最多 512 项及 8 MiB 原始 SVG（深浅资源分别计入）。批量替换先验证再提交；图标校验或 accessor 求值失败只撤销所属插件的图标，回退其他提供者或默认图标，插件保持 active、预览和命令继续可用。图标 accessor 在自身 memo 求值边界捕获异常，保留响应式恢复能力；非图标贡献异常仍按原有插件失败语义处理。图标诊断独立保存，通过 snapshot 的插件 error 展示（其他插件诊断优先）；后续有效响应式注册恢复图标时只清除图标诊断，不清除其他错误。停用、卸载、重载、失败和 host dispose 都撤销图标。多个插件冲突时，最近首次注册非空图标的插件覆盖，普通响应式替换保持其优先级；卸载恢复较早提供者，重载或清空后重新注册获得新的顺序。同一插件多个图标匹配时后面的贡献覆盖。

`host.fileIcons` 是稳定实例，只暴露图标变化给其 `subscribe`；React 消费必须使用独立稳定 context 和叶子订阅，不能让每个文件图标订阅宽 `useGuiPlugins` context。图标派生仅跟踪自身贡献，不跟踪 host session/layout/snapshot。相同内容替换复用已校验编码资源，最终可见图标不变则零通知；索引与编码缓存随窗口和插件生命周期释放。测试覆盖 50 次无关会话/布局/插件更新的零解析、零编码、零通知。

## Inventory、服务端与开关

GUI inventory 采用**当前连接服务的全局插件列表**。不把项目 plugins 当成窗口 GUI 代码来源；不能把列表请求失败视为空列表成功。服务切换必须清理旧贡献、client、监听与作用域状态。

启动不依赖 GUI inventory、client、host 或插件代码。应用通过 `ready` 提供主界面就绪条件：桌面/Web 等初始 splash 撤除且配置初始化完成，移动端等已连接的主界面配置初始化完成。Provider 保留 children，双 rAF 后再启用 inventory Query；显式文件需求也不能绕过这个首屏绘制门槛。门槛对当前 transport 首次绘制生效，配置恢复期间 `ready` 暂时回落不卸载已运行的 host；切换 transport 仍隔离并销毁旧宿主。移动 HTML 自带 120×120 Logo，位于 React root 内，在应用模块尚未执行时可见，首次 React commit 自然替换，不使用定时移除。

存在 enabled 且服务端 active 的 GUI 时，通过 `requestIdleCallback`（最长等待 2 秒；不支持时延后 1 秒）启动预加载，不再等第一次点击。`useGuiPlugins()` 保留 `requested` 与幂等 `requestLoad()`；文件预览或插件管理器的显式需求只跳过空闲等待。命令面板只消费启动阶段注册的命令快照，不触发加载，也不等待全部插件就绪。宿主动态导入前再让出绘制机会；`scheduling.ts` 串行调度已取得 bundle 的同步安装，每个插件独立跨双 rAF/任务边界，不把网络/IPC 等待加入串行队列。加载当前服务 inventory 中所有 enabled 且 active 的 `features.gui` 插件，不扫描历史项目，不按文件后缀推定能力；禁用项不下载。关闭入口保留需求、host 和已安装实例，重开复用同一 Query/cache；成功空 inventory 仍撤销 host。空闲、绘制和安装任务随停用、transport 切换或卸载取消，并在执行前再次核对 transport；inventory 在动态导入前后及响应后检查 generation。

GUI inventory、代码下载、缓存版本校验和安装全部后台静默执行，不显示全局 Dialog、手机 Sheet 或加载 toast，不提供“后台继续”入口。下载进度不另设全局计数或展示计时器；网络取消和迟到隔离仍由 Query/client 的生命周期负责。

inventory、host、bundle 失败由 Provider 的 `LoadErrors` 使用现有 toast 明确反馈，同一 runtime 的持续错误去重；setup/render 错误仍由 Surface 按所属插件报告。懒加载 Surface 保留局部 ErrorBoundary，chunk/render 失败不能替换主界面。插件加载不参与任何应用 startup gate，文件预览继续使用自己的局部 loading。

这是共享 Solid/DOM 主线程宿主的协作调度，不是 Worker 并行执行：单个第三方 CJS 求值或同步 setup 仍可产生长任务，无法被调度器抢占。保证的是主界面先完成绘制、不同插件之间让出绘制、异步下载互不阻塞；不承诺任意第三方同步代码的硬 CPU 时限。

需求一直保留至 transport 改变或 Provider 卸载。Provider 通过 `useSyncExternalStore` 直接订阅 runtime endpoint 事件，不依赖父组件或会话状态重绘来发现切换。切换清零 `requested`、取消旧 client 并销毁 host，迟到 inventory/bundle 不得进入新 host；新实例没有 GUI 时保持空宿主。仍挂载的文件预览和插件管理入口观察 `requested` 并重新调用 `requestLoad()`，命令面板继续只读新快照。未请求时 `refresh()` 只刷新列表和偏好；已请求时可重试 host、bundle 与失败 setup，成功插件依靠原 host 的 revision 去重保持挂载。

`loading` 覆盖 inventory pending、偏好未解析，以及已请求后的 host/bundle 首次获取与同步安装等待，失败结束该阶段等待。已有 bundle 的后台读取不再因 `isFetching` 进入加载态；window-only 同 revision 的 active 插件在安装/绘制调度之前直接复用，不重复 setup、render 或丢失面板状态。failed 实例仍可通过显式刷新重试，Electron native acquire/lease 检查保持原有行为。全局错误通过 `error` 暴露，bundle 错误保留在 `inventory[].error`，setup/render 失败由 `snapshot.plugins` 表达。各插件独立安装和失败；入口应在 host/snapshot 就绪变化时尝试链接，不以全部插件的 `loading` 结束作为成功插件可用的门槛。

Inventory 和 bundle 都由 TanStack Query 持有，键为 `[transport, 'plugins', 'gui', null, ...]`，复用既有 `plugin.updated`/配置更新/重连失效管线，无另起轮询。同 transport 的普通重连只重新读取 inventory，并重试尚无成功数据的 bundle，不让已有成功 bundle 失效；`plugin.updated`、`config.updated` 和手动刷新仍校验代码，事件与重连合批或在请求中迟到也不能丢失真正的更新。后台期间若代码变化但未收到更新事件，已有实例保留至下次实际更新事件、手动刷新或重入/切换 transport，不把连接恢复本身当作代码变化。加载 bundle 失败保留上次实例；成功空列表或服务端明确 failed 撤销对应实例。bundle revision 变化清理并替换，保持标签；相同 revision 的 active 实例不重启，failed 实例可手动刷新重试。GUI 开关先写入实例作用域存储，成功后才更新界面。

事件和手动刷新都先完成 inventory，再由 `refreshGuiBundles` 取消已移除插件的在途请求，只重取仍 active 的 GUI bundle。inventory 失败保留现有实例，不将旧列表当作新生命周期依据。bundle 请求若在此之后遇到当前插件的 `PluginNotFoundError`，再读一次 inventory；确认移除后通过 Query cancellation 结束，不缓存为加载错误。其他插件继续运行，重新安装由新的 inventory/bundle 激活。

### 持久代码与校验

端侧只持久化 GUI 代码和 revision 校验 token，不持久化插件 options。持久键按缓存 schema、GUI ABI、稳定 runtime 身份和插件 ID 隔离；transport/generation 只用于取消和迟到结果隔离，不作为磁盘分区，不在日常切换服务时删除缓存。代码使用 `runtimeFileStore` 的完整 Blob 事务及共享容量淘汰（单项 32 MiB、总计 256 MiB/128 项）；缓存不可用、损坏或淘汰时降级为完整网络读取。

revision 更新原位覆盖同 key。GUI 写入通过 `runtimeFileStore.write` 的可选第五参 `replaceTag`，使用不含 schema/ABI 的稳定分组 `JSON.stringify(['gui-code', runtime, pluginId])`：同一个 readwrite 事务写入新代码并删除同 tag 的其他 key，升级 schema/ABI 后也只保留该组一份代码；写入或清理失败全部回滚，保留旧代码。清理不匹配其他插件、其他 runtime 或图片；共享容量淘汰规则仍生效。已有同 key 未标记记录在下次写入时补 tag，无历史已发布 schema 的推测迁移。

精确 GUI GET 通过 `X-Yuri-Gui-Revision` 发送已有 token。Yuri 代理每次读取上游当前 bundle，以 revision 的 SHA-256 生成响应 token；匹配时返回 HTTP 200、`X-Yuri-Gui-Code: cached` 及空 `code`，保留本次权威 revision/options。客户端在 SDK 解码前补回持久代码。未匹配、无缓存或旧 host 则完整下载。请求失败不能用磁盘代码冒充新鲜成功，冷启动必须校验后才执行；已运行实例在刷新失败时继续保留。响应使用 `private, no-store`，不把 options 留在浏览器 HTTP 缓存中。

因此缓存未被淘汰且 revision 未变时，Yuri→客户端不重复传输代码；Yuri→OpenCode 仍须获取完整 bundle。npm 版本不能替代 revision，配置变化和本地插件修改由上游 revision 覆盖。bundle 请求最多并发两个；这限制网络工作量，不能为任意第三方同步 setup 提供硬 CPU 时限。每个插件独立就绪并 apply，不能等待全部插件完成才允许预览。iframe 的执行堆、组件初始化和 HTTPS 依赖由插件及浏览器 HTTP 缓存拥有，不属于此代码缓存。

服务端 `.` 与 GUI `./gui-experimental` 是同包的两个独立部分。技能由服务端 `ctx.skill.transform` 注册，工具由 `ctx.tool.transform` 注册；GUI 开关只影响窗口贡献。远程服务也必须安装 server part，本地 GUI 不能代替远端 skill/tool 注册。

## 文件与 Solid 生命周期

SDK 2.2.0 的文件接口是 `ctx.screen.current()?.file` 或面板的 `props.screen.file`。`sync(path)` 读文件并请求观察变更，`get(path)` 返回响应式状态，`unwatch(path)` 结束观察；不存在独立公开 `file.watch` 方法。宿主内部 watcher 需按 owner/session 正确引用计数和清理。

文件预览上限为 UTF-8 128 KiB，单文件模型最多 64 个缓存/观察项；超限显式报错。只有持有 lease 的文件以 2 秒前台 stat Query 观察变化；API owner 与宿主面板 lease 独立。stat/读取失败保留已有内容并标记错误，删除与恢复不会伪装为空成功。存储单项编码上限 2 MiB，失败写入不改变已显示值。

最后一个文件 lease 释放后，再次观察已加载文件会强制重读一次源码，不能把恢复监听时的首个 stat 当作缓存仍然新鲜的证据。宿主与插件 API 共用该重读，同一轮监听新增消费者不重复读取；同内容保留原状态引用，读取失败保留旧内容并暴露错误，显式 force sync 可重试。

响应式订阅按规范化路径及 file/missing/selection/scroll 字段隔离；没有消费者时释放订阅信号。已加载内容刷新不切换 loading，同内容、同错误、同选区和同滚动位置不通知，保留原 FileState/content 引用。并发 force 请求合并为当前读取加一次补读，继续使用 epoch 防止失效请求覆盖新状态。文件内容更新不通过 React 全局 snapshot 发布。

挂载 snapshot 的 panel/settings 提供明确 `pluginId`；仅所属插件 revision 或会话变化使对应 Solid 内容重挂。链接匹配仍跟踪全插件 readiness，以发现新增 handler。重复打开/隐藏/关闭及仍有其他消费者的文件 lease 释放不重新派生/通知；真实布局变化才传播，显式 focus 行为保留。

宿主性能回归以 64 文件的独立订阅为尺度：单文件更新不得唤醒其他文件，50 次无关插件更新不得重挂当前 DOM，同内容保存不通知消费者。浏览器验收分开记录保存→显示的轮询延迟、读取完成→DOM 更新耗时、空白帧、节点替换及滚动/选区稳定性；2 秒轮询不是亚秒实时性承诺，第三方插件自己的 render 实现由其独立项目验收。

布局/文件 lease 的同步变更复用已由 Solid 派生发布的 snapshot，只有尚未发布时才补发；空 host、失败插件和清理仍同步发布权威状态，不把通知延后到 microtask。挂载视图的 `props.tab` 通过 owner 内 memo 选择当前 tab：普通数据属性完全相同的 plain object 保持引用，避免全局 views 版本变化唤醒无关插件 effect；含 getter/setter 的替代对象不做值相等复用，防止保留旧闭包。focus/close 的瞬时 props 不创建该 memo。`GuiPluginHost.perf-evidence.test.tsx` 使用真实 Provider/Markdown/文件桥与可计数 CJS 夹具，守护流式更新零插件调用、关闭多文件零无关文件 effect、同内容 stat 更新零 effect；这不是完整 Eficy runtime 或真实浏览器延迟证据。

插件在 render/effect 内读取 `props.session`、`props.tab`，不能在初始化时解构并冻结它们。挂载贡献必须提供真实 SDK context 和共享 Solid owner；`usePlugin()` 在外部抛错，`bindPlugin()` 将跨插件组件固定到提供方 context。停用、卸载、切会话和切服务后，旧请求不得覆盖新文件，旧 owner 必须撤销注册与观察。

## 验证

使用本目录 focused Vitest 测试检查 host、bundle、files、preferences 和 storage。生产集成必须再验证真实 React/Solid 挂载、CSP、服务连接与文件事件；静态类型通过不代表所有平台可用。

`native.test.ts` 检查 IPC codec、快照/事件顺序、取消与 lease 清理；Electron 的 `gui-plugin-host.test.mjs` 覆盖多窗口共享 main、窗口隔离、非法来源、revision/读取失败、部分 setup 清理与导航取消。`scripts/gui-plugin-evidence.test.mjs` 用真实 Electron、正式 preload、窗口 host 和标准 CJS 插件，在 loopback Vite HMR 与 `yuri-ui://app` bundled 页面分别通过命令及无会话 TitlebarItem 动作生成有效 PDF；服务端 inventory/bundle 是受控夹具，不代表真实 Eficy 导出 UI、签名安装包或 Windows/Linux 验收。

`packages/ui/vitest.config.ts` 内联 Solid 和插件 SDK，使 happy-dom 测试与浏览器使用同一 owner graph；不需要额外 NODE_OPTIONS。`host.test.ts`、`files.test.ts` 验证注册、文件刷新、错误恢复、会话隔离和清理。`react.test.tsx` 验证空闲前 50 次 rerender 零 host import/零 bundle、空闲预加载后点击复用、空闲取消与迟到隔离、并发需求合并、关闭重开复用、禁用/无 GUI、慢 bundle loading、失败重试及 transport 迟到隔离；另覆盖全局目录切换零会话同步、冷加载元数据、真实目录迁移、切会话等待与旧会话迟到更新隔离。

真实 Chromium 已验证生产 host 与完整 Provider/管理器/文件桥/React modal 加载同一 CJS；桌面关闭和重新启用、移动 viewport + touch 下共享 Sheet 均可渲染。文件边界和服务响应使用验收夹具，此证据不等于 live OpenCode AI 调用、原生 Electron/iOS/Android 或 VS Code 实机验收。

Yuri 只维护通用插件宿主与最小契约测试夹具，不内置示例插件源码、运行时或发布产物。`GuiPluginLazyLoading.test.tsx` 用最小标准 CJS 夹具串联真实 Provider、Host、文件桥和文本预览，并覆盖插件先就绪再打开真实 `MobileResizableSheet`、覆盖/恢复窗口、源码选择保留和关闭重开；不能只用裸文件桥或模拟 mobile viewport 代替窗口栈激活回归。插件功能与打包验证属于插件独立仓库。

Eficy 已独立发布为 [`@eficy/opencode2-plugin`](https://www.npmjs.com/package/@eficy/opencode2-plugin)，源码和运行时验收位于 [独立仓库](https://github.com/yee94/opencode-eficy)。远端安装后由标准 inventory/bundle 链路发现，不需要 Yuri 特例或本地源码目录。
