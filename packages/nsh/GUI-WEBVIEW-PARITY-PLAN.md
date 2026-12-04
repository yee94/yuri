# NSH GUI 插件：对齐 WebView 模式的实施计划与进度

本文件是多 agent 共用的**唯一进度账本**。每个 agent 只能在自己的「工作流」小节内写进度，不要改别人小节。验收只认这里记录的真实命令与结果，未运行的写「未运行」。

## 目标

让 NSH 原生客户端完整复刻当前移动 WebView 模式下的 GUI 插件加载能力，范围：

1. HTML / iframe / 插件网络出口：WebView 模式下插件视图的 HTTP(S)/WS(S) 经 loopback SOCKS → Host `/api/gui-network/ws` → Host TCP 出口，使插件在手机上看到的网络与 Host 一致（localhost、内网、公网均从 Host 发起）。
2. Apps：Projects 顶部「应用」入口，卡片来自真实 `yuri.page` 注册，在手机 Sheet 中挂载同一页面（WebView 模式见 `packages/ui/src/components/gui-plugins/MobileGuiApps.tsx`、`GuiPluginPage.tsx`、`host.ts#mountPage`）。
3. 文件预览等已有路径（`registerFileView → openLink → filePanel`）保持不回退。

## 老逻辑参照（只读，不改）

- 协议与生命周期：`packages/web/server/lib/gui-network/DOCUMENTATION.md`、`packages/web/server/lib/gui-network/runtime.js`
- UI 通道：`packages/ui/src/lib/gui-network/channel.ts`、`packages/ui/src/lib/gui-plugins/mobile-network.ts`、`mobile-network-wire.ts`、`mobile-network-bridge.ts`
- WebView 模式 iOS SOCKS：`packages/mobile/ios/App/App/YuriGuiNetworkPlugin.swift`（`GuiSocksServer`、`direct` 目标、代理 `ProxyConfiguration(socksv5Proxy:)`）
- 宿主文档：`packages/ui/src/lib/gui-plugins/DOCUMENTATION.md`（「Capacitor 网络生命周期」「Yuri 全局主内容页面」）
- NSH 现状：`packages/nsh/GUI-PLUGIN-CONTRACT.md`、`GUI-CAPABILITIES-HANDOFF.md`、`DOCUMENTATION.md`

## 现状缺口（已核对代码）

| 缺口 | 证据 |
| --- | --- |
| NSH 没有 gui-network 网关 | `packages/nsh` 内无 `gui-network` / SOCKS 实现；Runtime 只有 resource/GUI GET 与 RPC lane |
| 外部 origin / WebSocket / 非 GET 资源在 GUI document 内 fail-closed | `gui-plugin-browser/resource-urls.ts` 抛 `GUI_RESOURCE_EXTERNAL_ORIGIN_CORE_GAP`、`GUI_RESOURCE_WEBSOCKET_CORE_GAP`、`GUI_RESOURCE_METHOD_CORE_GAP` |
| GUI 预览 WK 配置禁网 | `ios/GuiPluginPreviewBridge.swift` 使用 `WKContentRuleList`（`ResourceWebPreviewScope.networkRules`）和 `.nonPersistent()` 数据仓，无代理 |
| 无 Apps 入口，`yuri.page` 在 NSH 不可见 | `gui-plugin-factory.ts` / `gui-plugin-browser.ts` 固定 `narrow: true` 且无 `openPage`；host 在 `narrow && !mobilePageNetworkReady` 时 `yuri.pages` inactive、`mountPage` 抛 `GUI_PLUGIN_UNAVAILABLE` |
| 已有（不要重做） | 文件入口 `resources-gui.ts`、`GuiPluginPreviewBridge`、`GuiPluginRuntime`（认证 GUI GET/RPC lane）、`isHostResourceURL`、`prepareLoopback`、设备 system/toast/导出、资源 resolver |

## 总体设计约束

- iOS 先行；Android（`android/src/com/yee94/yuri/nsh/GuiPlugin*.java`）在 iOS 验收后作为独立后续工作流，不在第一阶段。
- Swift 持有凭据与传输，TS（NSH signals / browser-only GUI document）不拿 Bearer，不创建 URLSession/RelayTunnel，延续 `GUI-PLUGIN-CONTRACT.md` 的 scope/lease/exact-owner 模型。
- 网关**按需存在**：只有存在需要网络的 GUI 视图（Apps 页面、文件 HTML/iframe 预览、localhost 预览）时才持有租约；应用自身网络（同步、发送、配对）永不经过插件出口；`direct` 目标（当前 Relay 服务器、runtime 地址、已保存 LAN 候选）在 SOCKS CONNECT 时直连。
- 沿用 gui-network v1 协议原样：`ready`/`open`/`opened`/`credit`/`fin`/`close`/`ping`/`pong`，二进制帧前 4 字节为 big-endian stream ID，16 KiB 分块、128 KiB 每流 credit、32 流、60s 空闲关闭、1s→30s 指数退避；不新增第二协议或凭据存储。
- 失败文案只用已有 i18n key（`guiPlugins.error`、`guiPlugins.mobile.retry` 等），不新增未设计的错误文案；错误态保持克制。
- 不允许：git/GitHub 命令、新增依赖、修改 `../opencode`、记录或持久化凭据/Bearer、改动他人工作流的文件。已存在的注释不得修改或删除。
- 长驻服务/需要看日志的运行一律用 tmux，复用已有窗口。

## 工作流与文件所有权

| 编号 | 工作流 | 独占文件（只有该 agent 可写） | 依赖 |
| --- | --- | --- | --- |
| W1 | iOS gui-network 网关（SOCKS5 + gui-network v1 over 认证 WS lane）+ GUI WK 代理接入 + 租约生命周期 | `ios/GuiNetwork*.swift`（新建）、`ios/RuntimeBridge.swift` 中新增的 GUI-network capture 区块、`ios/GuiPluginPreviewBridge.swift` 的 WK 配置/代理区块、`tests/gui-network/**`（新建）、`scripts/build-ios.mjs` / `nsh.json` 中为其新增的条目、各 Swift 显式编译清单 | 无 |
| W2 | TS 预览内核：网络租约下放开外部 origin/WS/非 GET、capability 与 bootstrap 字段、page/catalog 模式（`narrow` 页面挂载、`openPage`、`mobilePageNetworkReady`）、browser-only GUI document 侧 | `gui-plugin-browser/**`、`gui-plugin-browser.ts`、`gui-plugin-entry.ts`、`gui-plugin-factory.ts`、`gui-plugin-composition.ts`、`gui-plugin-preview.ts`、`gui-plugin-channel.ts`、`gui-plugin-native-context*.ts`、对应 `*.test.*`、`scripts/build-gui-plugin-preview.mjs` | 与 W1 通过下方「接口合同」对接 |
| W3 | NSH Apps 入口与页面呈现（Projects 顶部「应用」、卡片列表、Sheet 内挂载、加载/重试、生命周期） | 新建 `gui-apps*.ts(x)`；`projects-presentation.ts` / `projects-home-sheet.tsx` / `application.tsx` 中仅新增 Apps 入口所需的最小接线；`gui-apps*.test.*` | 依赖 W2 的 `guiApps` 合同（先对合同编码，W2 落地后联调） |
| W4 | Swift page/catalog 呈现桥（`GuiPluginPreviewBridge` 的 intent 严格字段扩展、page 模式 present/close、Apps catalog 的离屏探测） | 与 W1 同文件，**W1 完成并被验收后才启动** | W1、W2 |
| W5（后续） | Android 对等 | `android/**` GuiNetwork / GuiPlugin* | iOS 验收通过 |

## 接口合同（W1 ↔ W2 ↔ W3，改动必须先改本节）

### 合同 A：网络租约（W1 提供，W2 消费）

- Swift 侧：`GuiNetworkLease` 由 `GuiPluginPreviewBridge` 在 present 前按需 `acquire`，owner 关闭 / Host 失效 / 后台时 `release`；`start` 携带 `direct` 目标；最后一个 owner 释放才关闭 loopback 监听并恢复 WK 数据仓配置。
- bootstrap 回复新增只读字段 `network: { ready: boolean }`：`ready=true` 表示该 document 的数据仓已指向网关。**默认 false，缺失视为 false**，此时 W2 保持原 CORE_GAP fail-closed 行为。
- 网关就绪后，GUI document 内：绝对 http(s)/ws(s) URL（含 localhost/内网/公网）不再被 `resource-urls.ts` 抛 CORE_GAP，而是原样交给 WK 网络栈（经 SOCKS）；`yuri-plugin://` 工作区资源路径、Host fs URL 重写保持不变。网关未就绪时行为与现在完全一致。
- 回环 IP 字面量（`127.0.0.1`、`[::1]`）在 iOS 26.5 模拟器的既有结论是绕过代理（见 `packages/web/server/lib/gui-network/DOCUMENTATION.md`），NSH 对此**不得宣称已修复**，要在验证记录里如实标注；`localhost` 与内置 loopback 预览（Host preview proxy）路径要通。

### 合同 B：Apps（W2 提供，W3 消费）

W3 只依赖这个窄接口（TS）：

```ts
type GuiApp = { key: string; pluginId: string; title: string; icon?: string };
type GuiAppsOwner = {
  /** 读取真实 inventory + 离屏加载后得到的 yuri.page 注册；失败显式 reject，空集合只表示成功的空。 */
  list(signal: AbortSignal): Promise<{ apps: readonly GuiApp[]; enabledPluginCount: number }>;
  open(key: string): Promise<void>;
  close(): Promise<void>;
};
```

- `enabledPluginCount > 0` 时 Apps 入口即显示（对应 WebView 的“已启用 GUI 插件立即显示，不等插件加载”）；Sheet 内显示加载/失败重试/暂无应用。
- 页面挂载沿用 `host.mountPage`，`narrow` 页面的前置条件是网络租约就绪（`mobilePageNetworkReady`）；未就绪时与 WebView 一致：入口显示错误与重试，不影响应用其他功能。

## 验收标准（我来逐项核对）

1. 每个工作流给出：改动文件清单、新增/更新的测试、真实运行命令与结果（含失败原样保留）、未验证项。
2. W1：Swift harness 用 `packages/web/server/lib/gui-network/runtime.js` 或等价真实协议服务验证 SOCKS5 CONNECT、credit/半关闭、`direct` 直连、空闲 60s 关闭、重连退避、租约最后释放才关监听；iOS SDK typecheck 与 macOS Foundation harness 编译通过。
3. W2：`bunx vitest run --config packages/nsh/gui-plugin-browser.vitest.config.mts`、`gui-plugin-context.vitest.config.mts`、相关 native/preview 测试、两套 tsc；网络未就绪时旧 CORE_GAP 回归必须仍然通过（不得删断言）。
4. W3：headless 挂载测试覆盖入口显示条件、Sheet 加载/重试/空态、一次只开一个页面、关闭释放租约；`bun run --cwd packages/nsh test:native` 与 `nsh:check` 通过。
5. 集成（我）：`bun run dead-code`（若本地可用）、NSH 类型检查、iOS 构建、能起模拟器时用真实 Host 做 localhost iframe/HTTP/WS 探测；做不到的明确写「未验证」。
6. 文档：更新 `packages/nsh/DOCUMENTATION.md`、`GUI-PLUGIN-CONTRACT.md`、`GUI-CAPABILITIES-HANDOFF.md` 中已变化的事实与剩余缺口（由对应工作流改，不得夸大）。

## 进度

### W1 iOS 网关
- 状态：W1 所有权内的 SOCKS 网关、协议客户端、Runtime capture、WK 代理与测试已实现。生产入口、Swift Relay allowlist 和连接存储的跨文件接线待集成。
- 改动文件：`ios/GuiNetwork{Wire,Gateway,Lease}.swift`、`ios/RuntimeBridge.swift`、`ios/GuiPluginPreviewBridge.swift`、`tests/gui-network/**`、`DOCUMENTATION.md`、`ios/README.md`。14 份显式 Swift 编译清单已加入三个新源文件，`build-ios.mjs` 已按目录自动收集，原生 capability 清单无需新增项目。
- 需要集成 owner 配合的跨文件接点：`ios/main.swift` 在已有 GUI capture 装配处设置 `captured.acquireNetwork = { [weak bridge] in guard let bridge else { throw CancellationError() }; return try await bridge.acquireGuiNetwork(expectedHost: expectedHost) }`。`ios/RelayTunnel.swift` 允许精确 `/api/gui-network/ws`，在 `openSocket` 的 `sendBinary` 为该路由允许最多 16 KiB + 4，并使用独立 inbox 配置（单帧 16 KiB + 4、消息数 4096、总缓存 5 MiB），保留其他端点预算和加密顺序。W1 按现有 `openWebSocket` 签名编写调用。
- `vitest.config.ts` 当前只匹配包根的测试。请集成 owner 在 `test.include` 加入 `packages/nsh/tests/gui-network/gateway.test.ts`，使包级命令同时纳入 W1 harness。W1 提供了继承同配置的聚焦入口。
- NSH `SavedConnection` 当前只保存选中的 `url` 和可选 `relay`，配对时其余 LAN 候选未落盘。W1 直接匹配所选 direct URL 或配对 Relay 服务器的规范 host:port。需要连接存储 owner 提供同一配对身份的可选 LAN 候选供运行时 capture，不能从别的连接记录推断，也无需新增凭据字段。
- W4 复用 `GuiPluginPreviewSurface` 的配置和 `prepareAndPresent` 中的 acquire/release 模式。需要执行插件 setup 的 page/catalog 走同一租约；只读取库存的 catalog 可直接用禁网配置。W2 读取原生 bootstrap `network.ready`，将现有 Host 文件与内置 preview proxy 继续交给 scoped resolver。
- Host 侧待修：Node 24.18.0 直接连接生产 `/api/gui-network/ws`、发送 393529 字节后 `fin`、逐帧返回 credit，2.5 秒后得到 `{ bytes: 393529, controls: [ 'ready', 'opened' ] }`。给 `runtime.js` 的 `pump` 在空 `readableLength` 时的分支补 `stream.socket.read(0)`，只在内存里执行同一探针，结果为 `{ bytes: 393529, controls: [ 'ready', 'opened', 'fin' ] }`。Swift 的双向半关闭由协议等价 fixture 验证，生产协议 fixture 验证完整字节。此 Host 文件属集成 owner。
- 未验证项：UIKit 模拟器和真机的 WK 外网/localhost HTTP、WebSocket 和 iframe，已有内置 loopback preview proxy 的设备端联调，系统挂起后监听重绑与代理刷新，启用网络后 WK sandbox 的真实进程行为。iOS 26.5 模拟器既有 `127.0.0.1`、`[::1]` 绕过代理的结论仍适用，真机未测。
- 实跑 `bunx vitest run --config packages/nsh/tests/gui-network/vitest.config.ts packages/nsh/tests/gui-network/gateway.test.ts`。全量 6 passed / 1 failed，含真实 60 秒空闲关闭、32 条流、断线仅退役代理流、1 秒和 2 秒退避、释放最后租约、迟到回调、credit 和字节保真。原始失败 `uses the production native relay capture and revokes it in background` → `Error: Unexpected end of SOCKS response (0/10 bytes)`。Swift Relay 现有 allowlist 还未接入该路由，故 GUI Relay 端到端未通过。直接使用包根配置运行同一测试文件返回 `No test files found, exiting with code 1`，原始 `include: packages/nsh/*.test.ts`。
- 最终变更后的同一专项命令加 `-t 'dials|credit|scope|native direct|caps'`，5 passed / 2 skipped。
- 在 `opencode` 临时目录 `w1-relay-snapshot.*` 用原编译 harness 验证 Relay owner 的候选改动，仅临时副本替换 `RelayTunnel.swift`。只开 allowlist 与 inbox 时原始失败 `Error: read ECONNRESET`，因为原 `sendBinary` 仅允许 terminal。三处接齐后运行临时 `node check.mjs <workspace> <snapshot>`，输出 `PASS isolated Relay allowlist + bounded inbox: scoped upgrade, fresh E2EE lane, 393529 bytes, background revocation`，exit 0。fixture 使用真实 Host GUI v1 和 Relay E2EE/dispatcher，检查共享 lane 仅收既有业务请求，独立 lane 收 mint 与 GUI upgrade。仓库内的原生 Relay 文件仍待 owner 接入。
- 实跑 `bunx vitest run --config packages/nsh/vitest.config.ts packages/nsh/gui-plugin-native.test.ts packages/nsh/gui-plugin-capabilities-native.test.ts packages/nsh/gui-plugin-ownership.test.ts packages/nsh/runtime-bridge-compile-inputs.test.ts`，4 files / 7 tests 通过。实跑 `bun run --cwd packages/nsh test:native`，末次输出 `Native bridge passed: direct and Relay auth, remote targets and scope generations, stale scopes, attachments, SSE, resource limits and redirects; Relay pairing fallback, one-time redemption, trusted HTTPS discovery and anonymous reachability`，exit 0。
- 实跑 `NSH_DIST="$PWD/packages/nsh/.nsh/toolchain/v0.7.2" node packages/nsh/scripts/check-resource-html-sdk.mjs`，真实 iOS SDK 与 NativeShell，末次 `typechecked: true, compiled: false, sources: 67, changedAfterSnapshot: []`；macOS harness 使用 `swiftc -swift-version 5 -warnings-as-errors` 编译。`bun run dead-code` exit 0，仍有仓库现有未引用项和配置提示。
- 原始失败保存在 `opencode` 临时目录 `w1-gui-network-*.log`。首轮测试 `Cannot find package 'ws' imported from .../tests/gui-network/fixture.mjs`，现复用 `packages/web` 已安装的 `ws`。迭代中记录过 `Unexpected end of SOCKS response (49152/393529 bytes)`、`TCP fixture timeout`、`missing bytes after FIN`、`expected 1 to be 2`。分别修正了 Network 半关闭时机、测试端读流与旧回调的测试事件顺序。一次 `test:native` 与编辑重叠，原始 `error: input file '.../GuiNetworkGateway.swift' was modified during the build`，静止后末次复跑通过。

### W2 TS 预览内核
- 状态：TS 内核及离线回归完成。共享 `host.ts` 已提供 `setMobilePageNetworkReady`、`setPage` 与 `mountPage`，且 `snapshot.pages` 独立于 `pagesLive` 收集实际注册。NSH factory 注入页面回调，`yuri.pages.open` 可在当前文档内切换同插件页面，仍只保留一个 mount。
- 实际 `host.ts` 缺少既有文档描述的 `system` 和 `toasts` 注入点，导致 NSH 现有 factory/device 无法通过类型检查，产物内的设备能力也无法送到原生。按本任务允许的共享 host 例外，恢复两个可选注入点以保留现有 NSH 设备回归；缺省仍运行原 Web/Capacitor clipboard/save/openExternal 与 toast 实现。页面和网络配置继续使用现有方法。
- W1 bootstrap：顶层可选 `network` 对象，唯一字段 `ready` 为布尔值。字段缺省等同 `false`；原生必须在该 owner 的 WK 数据仓代理及 CSP 均已生效后才发布 `true`。文件预览保持原有 scope、路径和关闭语义。
- W4 wire：复用 `plugins.preview.present` 与 `plugins.preview.close`。旧 file 请求仍接受缺省 `kind`，显式 `kind: 'file'` 使用原字段。Catalog `{kind:'catalog',inventoryOnly:boolean,directory?}`、Page `{kind:'page',key,directory?}` 增加同一 `expectedHost/owner/context`；bootstrap intent 省略 `context`。可选 directory 只能是调用者已有的权威工作区，无 directory 时无 workspace scope。`key` 为 host 生成的 canonical `JSON.stringify([pluginId,pageId])`。所有新增结构拒绝多余字段。
- W4 catalog 在同一独立文档离屏运行，`inventoryOnly:true` 只读全局库存及已禁用偏好，其他 catalog 执行插件 setup 并收集真实页面；两者均不挂载页面。完成只发送 `{name:'catalog',expectedHost,apps,enabledPluginCount}`，桥回复 `true` 并等确切 owner 退役后以 `{apps,enabledPluginCount}` 结算 present。失败使用现有 `state/error`，原生 present reject。Page 复用 state；真正挂载后才 present，成功关闭返回 `{closed:true}`，失败使用既有错误/Retry，Swift close 保持 `{expectedHost,owner}` → `true` 并等待真实退役。Catalog/Page 均按原 WK 主 frame、owner、scope 校验，关闭和超时撤销 exact ticket。
- W4 校验补充：`apps` 每项恰有 `key/pluginId/title`，可选字符串 `icon`；key 唯一且元组的插件 ID 必须等于 `pluginId`。插件 ID 非空、至多 1024 UTF-16 单元且无 ASCII 控制字符；页面 ID 去首尾空白后非空、原值至多 128 UTF-16 单元，key 至多 8192 UTF-16 单元。`enabledPluginCount` 为非负安全整数，至少等于 apps 涉及的不同插件数，包含已启用但 Host 标为 failed 的 GUI 插件。完整探测遇到该类失败、bundle/setup 失败或库存非法时拒绝，避免冒充完整目录；inventory-only 只返回计数和空 apps。旧 file bootstrap labels 的五字段形状与既有 `state` 错误路径沿用。
- W3 从 `gui-plugin-native-context-factory.ts` 导入 `createGuiAppsOwner`（构造参数沿用文件 binder 的 scope、appearance、locale、call、identify、isCurrent，另可给 `directory`）。合同 B 签名保持；具体工厂另提供 `listEnabledPlugins(signal): Promise<number>` 用于首页在加载 bundle 前显示入口。进入应用列表使用 `list(signal)`，离页/切 Host 调用 `close()`。`open` 等 native page modal 关闭结算，挂载/网络失败经原生现有 Retry 呈现或 reject。
- 改动文件：`gui-plugin-browser/resource-urls.ts`、`gui-plugin-{browser,channel,composition,entry,factory,preview,native-context-factory}.ts`、`gui-plugin-{artifact,device,native-context}.test.tsx`、`gui-plugin-preview.test.ts`、`scripts/build-gui-plugin-preview.mjs`、`../ui/src/lib/gui-plugins/host.ts`、`DOCUMENTATION.md`、`GUI-PLUGIN-CONTRACT.md` 与本节。
- `./node_modules/.bin/vitest run --config packages/nsh/gui-plugin-browser.vitest.config.mts`：最终 3 文件 / 49 项通过。旧 CORE_GAP 断言保留。新增租约 HTTP/WS 及凭据、外部 POST 正文和取消、真实 emitted catalog/page/失败、页内切换及 malformed bootstrap 测试。首轮 47 passed / 1 failed，失败为 `AssertionError: expected 'http://localhost:3000/__gui/files/work/a.txt' to be 'https://external.invalid/api' // Object.is equality`，已修同源重写判定。
- `./node_modules/.bin/vitest run --config packages/nsh/vitest.config.ts packages/nsh/gui-plugin-preview.test.ts packages/nsh/gui-plugin-native.test.ts packages/nsh/gui-plugin-ownership.test.ts packages/nsh/gui-plugin-transport.test.ts packages/nsh/gui-plugin-bundle.test.ts`：5 文件 / 17 项通过，新增严格 wire、失败非空、取消和 A→B→C close barrier。
- `./node_modules/.bin/vitest run --config packages/nsh/gui-plugin-context.vitest.config.mts`：2 文件 / 56 项通过，含无 Window 的 VM 中创建并调用 Apps owner 和 native context 依赖图守卫。
- `./node_modules/.bin/vitest run --project @yuriai/ui packages/ui/src/lib/gui-plugins/host.test.ts packages/ui/src/lib/gui-plugins/toast.test.ts`：2 文件 / 48 项通过，含共享宿主原有缺省行为。
- `node packages/nsh/scripts/build-gui-plugin-preview.mjs`：通过，1284 modules，IIFE 1418.98 kB。守卫额外拒绝 Apps signals/Sheet 和原生 context factory 进入独立 GUI document。
- `bun run dead-code`：退出 0，输出非阻断工作区提示和未使用项。它将独立 Vite 入口、browser adapters 和 fixture 报为 unused，正式产物测试与构建已执行这些入口。
- 两条 `tsc` 最终都退出 2，日志如下。初次试跑还报告过共享 host 缺 `system/toasts`、W2 scope 收窄问题和 W3 的 `leadingActions`，最终诊断中均已消失。

  ```text
  $ ./node_modules/.bin/tsc --noEmit -p packages/nsh/gui-plugin-browser.tsconfig.json
  packages/ui/src/lib/opencode/client.ts(97,38): error TS2339: Property 'env' does not exist on type 'ImportMeta'.
  packages/ui/src/lib/persistence.ts(451,14): error TS2339: Property '__zustand_config_store__' does not exist on type 'Window & typeof globalThis'.

  $ ./node_modules/.bin/tsc --noEmit -p packages/nsh/tsconfig.json
  packages/ui/src/contexts/hostRuntimeProviderView.tsx(50,11): error TS2786: 'HostRuntimeContext.Provider' cannot be used as a JSX component.
    Its return type 'ReactNode' is not a valid JSX element.
      Type 'bigint' is not assignable to type 'Element'.
  packages/ui/src/contexts/hostRuntimeProviderView.tsx(51,5): error TS2322: Type 'Element' is not assignable to type 'ReactNode'.
    Type 'ViewRef' is not assignable to type 'ReactNode'.
  packages/ui/src/lib/i18n/context.tsx(8,14): error TS2322: Type '({ children }: { children: ReactNode; }) => Element' is not assignable to type 'FC<{ children: ReactNode; }>'.
    Type 'Element' is not assignable to type 'ReactNode | Promise<ReactNode>'.
      Type 'ViewRef' is not assignable to type 'ReactNode | Promise<ReactNode>'.
  packages/ui/src/lib/i18n/context.tsx(40,11): error TS2786: 'I18nContext.Provider' cannot be used as a JSX component.
    Its return type 'ReactNode' is not a valid JSX element.
      Type 'bigint' is not assignable to type 'Element'.
  packages/ui/src/lib/opencode/client.ts(97,38): error TS2339: Property 'env' does not exist on type 'ImportMeta'.
  packages/ui/src/lib/opencode/client.ts(1024,78): error TS2339: Property 'cwd' does not exist on type '{ run(command: string, args?: string[] | null | undefined, options?: RunOptions | null | undefined): Promise<CommandOutput>; spawn(command: string, args?: string[] | ... 1 more ... | undefined, options?: SpawnOptions | ... 1 more ... | undefined): ChildProcess; ... 5 more ...; readonly arch: string; } & { ...; }'.
  packages/ui/src/lib/opencode/client.ts(1025,28): error TS2339: Property 'cwd' does not exist on type '{ run(command: string, args?: string[] | null | undefined, options?: RunOptions | null | undefined): Promise<CommandOutput>; spawn(command: string, args?: string[] | ... 1 more ... | undefined, options?: SpawnOptions | ... 1 more ... | undefined): ChildProcess; ... 5 more ...; readonly arch: string; } & { ...; }'.
  packages/ui/src/lib/persistence.ts(451,14): error TS2339: Property '__zustand_config_store__' does not exist on type 'Window & typeof globalThis'.
  packages/ui/src/lib/prompt-attachment-upload.ts(35,11): error TS7006: Parameter 'segment' implicitly has an 'any' type.
  ```

- 未运行：UIKit/WK Apps modal 和离屏探测、与 W1 实际 Host 出口集成、真实 Host/插件/Eficy、整包 iOS/Android。`127.0.0.1` / `[::1]` 的 WK 代理旁路仍待设备验证。目录未传入时 W4 须禁用 workspace scheme resolver，不能以 `/` 代入。

### W3 Apps 入口
- 状态：目录、卡片、Sheet 与精确退休已实现，已对接 W2 的 `createGuiAppsOwner` 与 `listEnabledPlugins`。生产入口仍需集成 owner 在 `projects.tsx` 的 `ProjectsHomeProps` 添加可选 `leadingActions?: () => JSX.Element`，并在 `OuterHeader` 内搜索按钮前渲染 `{props.leadingActions?.()}`。该文件不在 W3 所有权内，当前 `application.tsx` 已传入此 slot。
- 改动：`gui-apps.ts`（目录与页面代际）、`gui-apps-sheet.tsx`（入口、两列卡片与 Sheet）、`gui-apps-native.ts`（权威库存与 W2 工厂装配）、`gui-apps-native.test.ts`（真实引擎、假 owner）、`application.tsx`（Projects 与根生命周期接线）、`DOCUMENTATION.md`（模块表）。目前只在原生 iOS 装配正式 owner，符合一期范围。
- `bunx vitest run --config packages/nsh/vitest.config.ts packages/nsh/gui-apps-native.test.ts`：`Test Files  1 passed (1)`、`Tests  1 passed (1)`。内层 NSH JUnit 确认两项均实际运行，覆盖库存门控、先呈现 Sheet 再请求、加载/失败重试/空态、注册页面列表、单页、关闭失败及精确重试、Host 迟到目录与页面结果。
- `bunx vitest run --config packages/nsh/vitest.config.ts packages/nsh/projects.test.ts packages/nsh/projects-order-gesture.test.ts packages/nsh/projects-insets-native.test.ts packages/nsh/projects-home-sheet.test.ts`：改前 `Test Files  1 failed | 3 passed (4)`、`Tests  61 failed | 41 passed (102)`，失败原因为 `Error: ./read-swr`（VM loader）。改后工作区含并行更新，复跑 `Test Files  4 passed (4)`、`Tests  103 passed (103)`，W3 未编辑既有测试。
- `bun run dead-code`：退出 0，报告 `Unused files (142)`、`Unused exports (768)`、`Unused exported types (572)`，未列出 `gui-apps*`。
- `bun run --cwd packages/nsh test:native`：首跑退出 1，原始首条错误为 `error: cannot convert value of type 'RelayTunnel.Response' (aka '(status: Int, headers: Dictionary<String, String>, body: Data)') to expected argument type 'TerminalHTTPResponse'`，并两次报告 `error: input file '…/ios/RuntimeBridge.swift' was modified during the build`。复跑退出 0，输出 `Native bridge passed: direct and Relay auth, remote targets and scope generations, stale scopes, attachments, SSE, resource limits and redirects; Relay pairing fallback, one-time redemption, trusted HTTPS discovery and anonymous reachability`。
- `bun run --cwd packages/nsh nsh:check` 退出 1，`tsc --noEmit -p packages/nsh/tsconfig.json` 退出 2。以下保留最终检查错误的原始首行，完整输出同时保存在会话的 `nsh-check-final.log`、`tsc-final.log` 等本地构建日志。

```text
../ui/src/contexts/hostRuntimeProviderView.tsx(50,11): error TS2786: 'HostRuntimeContext.Provider' cannot be used as a JSX component.
../ui/src/contexts/hostRuntimeProviderView.tsx(51,5): error TS2322: Type 'Element' is not assignable to type 'ReactNode'.
../ui/src/lib/i18n/context.tsx(8,14): error TS2322: Type '({ children }: { children: ReactNode; }) => Element' is not assignable to type 'FC<{ children: ReactNode; }>'.
../ui/src/lib/i18n/context.tsx(40,11): error TS2786: 'I18nContext.Provider' cannot be used as a JSX component.
../ui/src/lib/opencode/client.ts(97,38): error TS2339: Property 'env' does not exist on type 'ImportMeta'.
../ui/src/lib/opencode/client.ts(1024,78): error TS2339: Property 'cwd' does not exist on type '{ run(command: string, args?: string[] | null | undefined, options?: RunOptions | null | undefined): Promise<CommandOutput>; spawn(command: string, args?: string[] | null | undefined, options?: SpawnOptions | ... 1 more ... | undefined): ChildProcess; ... 5 more ...; readonly arch: string; } & { ...; }'.
../ui/src/lib/opencode/client.ts(1025,28): error TS2339: Property 'cwd' does not exist on type '{ run(command: string, args?: string[] | null | undefined, options?: RunOptions | null | undefined): Promise<CommandOutput>; spawn(command: string, args?: string[] | null | undefined, options?: SpawnOptions | ... 1 more ... | undefined): ChildProcess; ... 5 more ...; readonly arch: string; } & { ...; }'.
../ui/src/lib/persistence.ts(451,14): error TS2339: Property '__zustand_config_store__' does not exist on type 'Window & typeof globalThis'.
../ui/src/lib/prompt-attachment-upload.ts(35,11): error TS7006: Parameter 'segment' implicitly has an 'any' type.
../ui/src/lib/relay/tunnel-client.ts(65,15): error TS2345: Argument of type 'string | ArrayBuffer | Uint8Array<ArrayBufferLike>' is not assignable to parameter of type 'string | Blob | BufferSource'.
../ui/src/lib/relay/tunnel-client.ts(124,15): error TS2345: Argument of type 'string | ArrayBuffer | ArrayBufferView<ArrayBufferLike>' is not assignable to parameter of type 'string | Blob | BufferSource'.
../ui/src/lib/uuid.ts(12,5): error TS2322: Type '((bytes: Uint8Array<ArrayBufferLike>) => ArrayBufferView<ArrayBuffer>) | undefined' is not assignable to type '((bytes: Uint8Array<ArrayBufferLike>) => Uint8Array<ArrayBufferLike>) | undefined'.
../ui/src/lib/uuid.ts(13,54): error TS2345: Argument of type 'Uint8Array<ArrayBufferLike>' is not assignable to parameter of type 'ArrayBufferView<ArrayBuffer>'.
error type check failed (exit status: 1)
```

- 未验证：Projects 生产标题栏实际几何、iOS UIKit 下滑和 WK 页面控制器、Direct/Relay 真实 Host 插件、代理租约及 Android。联调须确认 inventory-only 只读且不启动插件 bundle、`open` 在页面实际关闭时结算、`close` 等待对应 Swift ticket 和网络租约退休。W3 测试的 fake owner 只验证控制器如何消费这些结果。

### W4 Swift page/catalog 桥
- 状态：iOS 原生桥已接入现有 `plugins.preview.present/close`，使用 W1 的租约和 W2/W3 的现有调用。兼容缺省 `kind` 的 file。库存与完整目录均使用离屏 WK，库存只读且不申请租约。完整目录只有收到主 frame 的同 scope 完整结果才回包，失败或 30 秒超时退役原 ticket。页面在挂载确认后呈现，错误复用已有 Error/Retry。关闭等待确切 UIKit completion 和租约释放。没有目录时禁用工作区 scheme resolver。
- 改动文件：`ios/GuiPluginPreviewBridge.swift`、`gui-plugin-native.test.ts`、`gui-plugin-ownership.test.ts`、`DOCUMENTATION.md`、`GUI-PLUGIN-CONTRACT.md`、`ios/README.md` 和本节。没有新增 Swift 源文件，检索现有显式编译清单均已有 `GuiNetworkLease.swift`。
- 测试覆盖：Foundation 严格校验模式字段、含 Unicode 和控制字符转义的 JS canonical key、JSON 类型、重复 key、目录最少启用数和空库存结果。使用真实 `GuiNetworkLease` 的替身 release 回调断言库存零获取、完整目录释放先于页面获取、同 lease 的 A 晚关不清 B、关闭中禁止接力及迟到获取只释放自身租约。
- `bunx vitest run --config packages/nsh/vitest.config.ts packages/nsh/gui-plugin-native.test.ts packages/nsh/gui-plugin-ownership.test.ts packages/nsh/gui-plugin-capabilities-native.test.ts packages/nsh/gui-plugin-runtime-regression.test.ts packages/nsh/runtime-bridge-compile-inputs.test.ts` → 5 文件 / 141 项通过，最终退出 0（`focused-final.log`）。
- `bunx vitest run --config packages/nsh/vitest.config.ts packages/nsh/tests/gui-network/gateway.test.ts` → 1 文件 / 7 项通过，107.52 秒，退出 0，含真实 direct 和生产认证 Relay capture 合成 Host（`gateway.log`）。
- `bun run --cwd packages/nsh test:native` → 退出 0，原始输出 `Native bridge passed: direct and Relay auth, remote targets and scope generations, stale scopes, attachments, SSE, resource limits and redirects; Relay pairing fallback, one-time redemption, trusted HTTPS discovery and anonymous reachability`（`native-final.log`）。
- `NSH_DIST="$PWD/packages/nsh/.nsh/toolchain/v0.7.2" node packages/nsh/scripts/check-resource-html-sdk.mjs` → 退出 0，真实 iOS 26.5 模拟器 SDK 与 NativeShell，对含 `ios/main.swift` 和 `ios/GuiPluginPreviewBridge.swift` 的 67 个源文件执行 typecheck，`typechecked:true, compiled:false, changedAfterSnapshot:[]`（`sdk-final.log` 和 `evidence.json`）。
- `NSH_DIST="$PWD/packages/nsh/.nsh/toolchain/v0.7.2" node packages/nsh/scripts/build-ios.mjs` → arm64 `YuriNative.app` 构建通过，`codesign --verify --deep --strict packages/nsh/.nsh/out/YuriNative.app` 退出 0。首跑与预览桥最后一轮编辑重叠，原始 stderr 两次报告 `error: input file '…/ios/GuiPluginPreviewBridge.swift' was modified during the build`，原始父错误 `Error: xcrun failed (1)`（分别见 `ios-build.log` 和 `ios-build-final.log`）。
- `bunx vitest run --config packages/nsh/vitest.config.ts packages/nsh/gui-apps-native.test.ts` → 1 文件 / 1 项通过。`bunx vitest run --config packages/nsh/gui-plugin-browser.vitest.config.mts` → 3 文件 / 49 项通过。`bun run dead-code` 退出 0，仍报告仓库已有未使用项和配置提示（`apps-headless.log`、`browser.log`、`dead-code.log`）。
- `NSH_DIST="$PWD/packages/nsh/.nsh/toolchain/v0.7.2" node packages/nsh/scripts/build-gui-wk-boundary.mjs` → `run-26c6a1fb`、`built-not-run`；原 fixture 六项安全子文档用例本轮只重建。
- 真实 WK 探针在独占 iPhone 17 Pro / iOS 26.5 模拟器运行。临时载体链接实际 UIKit、NativeShell、生产 Swift 桥及正式 GUI bundle，库存和插件使用合成 capture，网络由真实 W1 SOCKS 网关和生产 Host `attachGuiNetwork` 处理，通过 `serve-sim` 的 AX 找到并点击既有 Retry。实测离屏库存无租约或 bundle 读取，完整目录正确收集后一并释放，失败插件目录拒绝且释放，页面首次无法获取租约时显示 Error/Retry，点击后成功挂载。三种 `localhost` 目标均有网关 `open` 记录及应用回读，Host 原始输出 `probe HTTP GET /http`、`probe iframe /iframe`、`probe WebSocket w4-ping`，随后确切页面关闭并释放租约。初次扩展探针用 320×480 兼容模式的 AX 尺寸归一化点击，触点未到达 Retry，原始结果 `fail: Failure(phase: "network-and-mounted")`。临时载体启用正常全屏尺寸后复跑通过，未以夹具修正替代生产代码（`probe-retry-first/probe-final.log`、`probe-retry.log`、`probe-result.json`）。
- 最终重跑 `/bin/zsh -f "$w4_log/run-probe.zsh"`（`w4_log` 指向下述临时目录）→ 退出 0，重复通过所有 WK 步骤；额外让完整目录的库存读取挂起 60 秒，实测在 30 秒截止时拒绝且释放确切租约，原始事件 `catalog-timeout-rejected-and-released`（`probe-timeout.log`、`probe-result.json`）。
- 原始输出、退出状态、临时探针及源哈希保存在 OpenCode 临时目录 `w4-gui.54TF1U/`。
- 未验证：生产 Projects → Apps 的真实 Host 与第三方插件完整链路、物理 iOS 设备、UIKit 的后台/Host 切换和交互式下滑关闭、Android。`127.0.0.1` / `[::1]` 的 WK 代理旁路仍是已知平台边界，本次探针只测 `localhost`。已保存 LAN 候选仍待连接存储接入。

### 验收记录（仅我写）
- 集成（我）已完成 W1/W3 的跨文件接点：`ios/main.swift` 设置 `captured.acquireNetwork`；`ios/RelayTunnel.swift` 放行 `/api/gui-network/ws`、独立 inbox（16 KiB+4 单帧、4096 条、5 MiB）、该路由 `sendBinary` 上限 16 KiB+4；`packages/nsh/vitest.config.ts` include 加入 `tests/gui-network/gateway.test.ts`；`packages/nsh/projects.tsx` 增加 `leadingActions` 插槽并渲染在 `OuterHeader` 搜索按钮前。
- 真实运行：`bunx vitest run --config packages/nsh/vitest.config.ts packages/nsh/tests/gui-network/gateway.test.ts` → 7/7 通过（含此前失败的生产 Relay 用例）；`bun run --cwd packages/nsh test:native` 通过；`check-resource-html-sdk.mjs` typechecked:true。`tsc -p packages/nsh/tsconfig.json` 在 `packages/nsh` 内无诊断（剩余诊断均在 `packages/ui`，与本改动无关）。
- Host 侧 `packages/web/server/lib/gui-network/runtime.js` 的 `pump` 在缓冲为空时补 `socket.read(0)`（W1 在独立探针中复现了大响应后漏发 `fin`）。我新增的 `runtime.test.js` 回归（393529 字节回显 + fin）**在撤销该修复后仍然通过，因此它不能证明修复**，只是半关闭契约测试；该修复没有红绿证据，仅有 W1 的单独探针。
- 未接：连接存储未保存同一配对身份的 LAN 候选，`direct` 目标目前只匹配所选 direct URL 与配对 Relay 服务器（WebView 模式还包含已保存 LAN 候选）。需要连接存储 owner 提供后再补。
- W4 验收（我）：重跑 `gui-plugin-native/ownership/capabilities-native/runtime-regression/runtime-bridge-compile-inputs/gui-apps-native` 6 files / 142 tests 通过；`gui-plugin-browser.vitest.config.mts` 3 files / 49 tests 通过；`test:native` 通过。读取 W4 的 `probe-result.json`：result=pass，事件含 inventory 离屏无租约无 bundle、完整目录获取并释放租约、失败目录 reject 并释放、page 首次 acquire 失败后 Retry 成功、page probe 返回 frame/http/ws 三项、关闭后释放、目录超时 reject 并释放。我没有自己重跑模拟器探针，也没有独立核对「流量确实经过 SOCKS」，该结论来自 W4 的探针记录。
- 仍未验证：生产 Projects → Apps 在真实 Host 与第三方/Eficy 插件上的整链、物理设备、UIKit 下滑关闭、后台与 Host 切换、Android（W5 未启动）。`127.0.0.1` / `[::1]` 绕过代理的平台限制仍在，不宣称已修复。已保存 LAN 候选的 `direct` 目标仍待连接存储接入。Host `runtime.js` 的 `socket.read(0)` 修复仅有 W1 探针依据，无红绿回归。
