# NSH 移动设置页面

布局数值归 `native-density.ts` 的 `settings`；展示归 `settings-controls.tsx`，主题、UI 字体和字号沿用根 `appearance`。页内不另设圆角、卡片 padding/gap、分隔线、说明字号或固定输入宽度。目录/清单保留各自的列表交互，代码编辑器保留字体、编辑、焦点与权限；只共用外层布局。

| 移动 Web / iOS 26 对照 | NSH 调用基线（100% density） |
| --- | --- |
| `MobileSettingsTab` → `SettingsView`：画布使用当前 Yuri 主题的 `surface.background`，分组卡片、正文和细边沿用同一主题的语义色。滚动层横向 gutter 16、正文顶部 12、尾部 dock 高度 + 24 | `settingsPalette()` / `settingsCanvasStyle()` + `contentStyle={settingsPageContent()}`；顶栏渐隐使用 `fadeColor={settingsPalette().canvas}` 避免接缝；需要避让叠放底栏的宿主把已测 inset 传给 `settingsPageContent(bottomInset)` |
| `MobileDetailNavigation`：唯一二级页标题与返回；Web 15/21 中置、保留 safe area | `NavPage` 持有标题、系统返回和安全区；Android 统一隐藏原生 `Toolbar` 并叠放透明渐变遮罩 + 悬浮圆按钮（`overlayContent` 让滚动内容穿过顶部遮罩，`settingsPageContent()` 与 `createSettingsTargetNavigation` 自动加上顶栏高度）。整页编辑把圆形确认按钮放进 `headerRight`，滚动正文从第一个字段开始 |
| iOS 26 inset-grouped 卡片：组间 20、标题与卡片 7、标题及外部说明横向 inset 16；卡片半径 26（iOS `continuous` 连续圆角）、`0.5pt` 细边，卡片底色由 `resolveSettingsPalette` 从当前主题 `surface.elevated` / `subtle` / `muted` 派生并在所有明暗主题下保证与画布的清晰层级 | `SettingsGroup label description actions`；说明在卡外，作用域独立的保存用 `actions`。所有「保存」统一用圆形 `SettingsConfirmButton`：整页保存经 `SettingsPageActions` 放进导航栏右上角（iOS 26 系统液态玻璃），分组内保存在 iOS 26 上用 `glassEffect: 'regular'` 的同尺寸圆钮，其他平台回退为 `bg-secondary` 圆钮；不再使用文字胶囊。Android 跳过 `borderCurve: 'continuous'` 与模糊 `boxShadow`，使用 `0.5pt` 静态细边 |
| 行最小 52、横向 15、纵向 11；内缩 `0.5pt` 细分隔线（普通行 `left: 16`，带图标导航行 `left: 58` 不切断图标列）；紧凑列间距 12 | `SettingsRow`。第二条起传 `separated`（动态列表用有序可见行的 `index() > 0`），可选 `dividerInset`。移动基线下，行最小高度按 Host 间距调整，并保留 36pt 下限 |
| 设置首页头卡与底部独立圆形用量 Tab：设置首页顶部保留原生搜索框与当前连接实例头卡（`52pt` 渐变 Squircle + 在线状态点与连接方式胶囊），不再在设置页重复展示用量入口；其余分组使用 `30pt` 渐变 Squircle `SettingsIconTile`、行尾真实状态值与右箭头 | 底部导航右侧独立放置圆形液态玻璃 Tab 按钮 `UsageDockBar`（iOS `62×62`，iOS 26+ 通过 `ios/UsageOrbGlass.swift` 挂载原生交互式 `UIGlassEffect(style: .regular)` + `isInteractive = true`，按今日花费温度自动切换 5 档色温并平滑动画过渡 `tintColor`，由 UIKit 原生提供按压流光、折射形变与弹性回弹；配合弹簧入场、三柱阶梯生长、数据跳变微动效与选中内环绽放，全部尊重 `reduceMotion()`）。点击直接切换到独立一级 Tab `4` 展示完整高密度 `UsageInsightsPage`（带同步弹簧入场）而非推入二级页，同时 `TabAvatar.swift` 清除左侧 `UITabBar` 选中态；Android 侧使用 `54×54` 紧凑几何（与 `androidFloatingTabBar` 54dp 悬浮胶囊对齐）及 `androidFloatingSurface()` 实底与分级色边降级 |
| 移动字段/值 13/22，说明 12/16，组标题 12.5/16（纯拉丁 13/16，600 字重） | `SettingsRow`/`SettingsValue` 使用统一样式；13pt UI 字号随现有 Host 字号百分比，12pt 和行高是固定值 |
| 右侧内容宽度上限 60%、320pt；紧凑控件 36pt、圆角 10、横向 8；静止透明，聚焦用交互填充 | 行内列以 NSH 行内容区计算 60% 并另限 320pt；用 `SettingsTextInput` / `SettingsSelect` / `SettingsValue numeric`。短输入使用 Web 的 160pt 默认宽度并允许收缩；堆叠输入可用 `fullWidth`，不用本地定宽 |
| Boolean 为同宽 Off／On，各最小 44×36，轨道圆角 12 / padding 3 / gap 2，滑块圆角 9；显示当前值且重选无操作 | `SettingsToggleRow` 负责左侧行操作。iOS 用同名 AX 容器内两个独立的 radio 触控区域；其他平台用原生 RadioGroup，在支持的桌面和 Web 平台保留方向键与单一 Tab 入口。单独 `SettingsSwitch` 可用于分组 actions |

单选类控件共用同一套材质，不再各自画边框和圆点，二、三级页的嵌套不超过「分组卡片 → 行」两层可见边界：

| 场景 | 呈现 | 入口 |
| --- | --- | --- |
| 少量互斥选项（Auto／WebSocket／SSE、主题模式、Keymap） | 下沉轨道（带 `0.5pt` 内敛细边）+ 选中凸起按钮滑块（带立体细边：iOS 叠加投影，Android 用深色顶高光／底阴影边与静态柔光替代模糊投影），选中字重 600；占满行宽的版本等分选项宽度 | `settingsSegmentedTrack` / `settingsSegmentedOption` / `settingsSegmentedText`，`SettingsSwitch` 使用同一组 |
| 纯文字单选列表（Diff 布局） | 整行可点，右端强调色对勾，未选中留空位不挪动文字；行间用内缩细分隔线 | `SettingsCheckMark` |
| 带示意图的选项（聊天渲染模式） | 选项是整行 `flush` 行：标题 + 右端选中圆标，下方示意图为无边框下沉填充；选中项的示意线条染强调色 | `SettingsSelectionMark`、`palette.inset` / `insetLine` / `accentLine` |

搜索框、状态胶囊、分段控件和选中圆标沿用固定的浅色／深色中性配色。浅色分段轨道为半透明灰、选中滑块为白色；深色分段轨道为下沉暗槽（`rgba(0, 0, 0, 0.34)`）、选中滑块为抬升中性亮层（`rgba(255, 255, 255, 0.18)`），在所有深色主题卡片上都保持「暗槽 < 卡片 < 亮按钮」的三层立体层次。

按压、聚焦和选中状态都不额外加描边。设置页内所有操作按钮（`settingsAction` / 紧凑胶囊 `settingsActionCompact`、关于页操作、半浮层关闭钮及非液态玻璃圆形操作回退）统一使用与分段控件轨道相同的固定 iOS 灰填充（浅色 `rgb(120 120 128 / .14)`、深色 `rgb(118 118 128 / .28)`，按压降低不透明度，无描边，正文 `text-sm font-medium`），不跟随主题：主题卡片底色可能等于 `secondary`，用它会让按钮与卡片同色；多按钮行或整行操作区使用 `layout="stacked"` 避免在窄屏下被行内列裁切。

iOS 和 Android 的组间距、行内纵向留白和紧凑控件尺寸按 1.06 倍移动基线计算。行最小高度以 `52 × sqrt(padding / 100)` 计算，iOS 再乘 1.06。

```tsx
<Scroll ref={scroll} onScroll={navigation.onScroll} class="flex-1" contentStyle={settingsPageContent()}>
  <SettingsGroup label={title} description={longHelp}>
    <SettingsTarget id={existingTarget} target={target} onReveal={navigation.reveal}>
      <SettingsToggleRow label={toggleLabel} checked={enabled()} disabled={busy()} onChange={setEnabled} />
    </SettingsTarget>
    <SettingsRow label={valueLabel} description={shortHelp} separated>
      <SettingsSelect label={valueLabel} value={value()} items={items} disabled={busy()} onChange={setValue} />
    </SettingsRow>
  </SettingsGroup>
  <SettingsField label={editorLabel} description={editorHelp} descriptionPlacement="outside" layout="stacked">
    <SettingsTextInput accessibilityLabel={editorLabel} value={draft()} onChange={setDraft} multiline />
  </SettingsField>
</Scroll>
```

- 整页保存使用 `SettingsConfirmButton` 和原生导航栏的 `headerRight`。编辑者可通过 `SettingsPageActions` 把原有提交回调接入宿主的标题栏。独立字段组仍通过 `SettingsGroup.actions` 提交，搜索锚点随原字段保留。
- 外观与聊天偏好的保存反馈复用确认按钮。保存期间在同一位置显示菊花，确认后短暂显示绿色勾选。失败使用浮动通知，回执恢复可从原按钮发起。保存反馈和错误通知均不改变正文布局。
- 导航栏确认按钮沿用 NSH 的图标动作尺寸。iOS 26 使用 36pt 正方形内容，由 UIKit 为单个动作绘制 44pt 圆形玻璃底。Android 导航栏采用 40dp `bg-card border border-border/50` 圆形悬浮按钮与返回按钮材质一致；半浮层和旧系统沿用 40pt 自绘圆形按钮。
- 半浮层编辑使用 `NativeSheet` 与 `SettingsEditorSheetHeader`，标题栏左侧关闭，右侧使用同一个圆形确认按钮，正文使用相同的分组、字段和输入控件。设置半浮层和设置内的选择器使用 `settingsCanvasStyle()`。关闭保护、校验和写入回读由原编辑者负责。
- 设置页和半浮层在固定视口内叠放加载菊花，菊花不占正文空间、不拦截触摸。目录或状态随页面打开读取，支持下拉的页面也可通过手势重新读取。项目切换和技能附属文件读取失败时可在原浮层重试，技能文件读完才允许保存。
- 页面第一行不放独立操作行：整页操作（新建、全部重置、恢复等）通过 `SettingsPageActions` 以圆形图标按钮放进导航栏。
- 读取或保存失败不在正文里留红字或「不可用」行，也不加「重试」行：`SettingsFeedback` 与 `SettingsErrorToast` 以浮动 `NativeToast` 报告，同一结果只弹一次。恢复方式依次为：下拉刷新、再次执行原操作、退出后重新进入。读取失败的选择器保持禁用即可。例外：未确认的写入需要的「回读／核对」按钮（配额凭据、Git 凭据、GitHub、保留策略逐条结果）仍保留；Passkey 读取遇到 401 时，「无法加载 passkey」这一行本身可点，点按后完成管理授权并重新读取。只有输入校验提示（必填、格式、天数等）可以留在字段旁。
- 设置首页搜索在 iOS 使用 `UISearchTextField`，iOS 26 使用交互式 `UIGlassEffect`，旧版 iOS 使用系统模糊材质。UIKit 在聚焦和失焦时收放搜索框和取消按钮，并遵循「减少动态效果」。NSH 继续负责设置索引、结果导航和返回时保留查询。未注册 UIKit 控件的宿主继续使用 NSH 搜索输入。
- 独立字段用 `SettingsField`，字段名只显示一次；短辅助信息留在行内，长说明用 `descriptionPlacement="outside"`。复杂编辑器用 `layout="stacked"`；无行内标签、需要贴卡边的独立编辑器用 `layout="flush"`。`footer` 跨列，邻接操作放同一控件列。
- `SettingsTarget`、本地／Host 权限、ready/busy、原请求、提交、回读和重试沿用页面 owner。初始未知值等待回读。保持控制自身的 AX 名称及测试 ID。
- 计划、Bot 编辑、已保存连接编辑及重新授权也使用同一画布和分组。计划的日期、分段时间输入和提示词补全沿用各自的交互组件，运行历史使用设置浮层标题栏。写入已确认但回读待完成时，导航栏确认按钮接手回读。编辑页不再在底部重复放「取消」大胶囊按钮，统一通过导航栏返回与侧滑手势离开并保留未保存确认；页面级破坏性/维护操作（如清空聊天记录、删除）收进底部独立 `SettingsGroup` 卡片内的 `SettingsActionRow` 居中操作行，操作反馈走 `SettingsFeedback` 悬浮通知。

## 桌面设置作用域与精简导航

- NSH 设置导航收拢为 **3 分组、单层平铺（Desktop 16 页 / Mobile 15 个目的地，0 个二级子配置页）**：
  - **通用**（`general`）：`通用`（`settings-general.tsx`，包含外观、语言与桌面端侧边栏品牌 Logo、独立的字体与间距区、对话交互 4 项核心开关，移除 Web/PWA 幽灵项）、`快捷键`（仅桌面）、`通知`（完整保留，含系统权限与 8 类独立事件开关）、`语音`（完整保留，支持火山引擎 / 本地模型 / 云端 TTS & STT 与测试台）、`用量显示`（双栏）、`账号与设备`（`settings-swarm.tsx`，蜂群空间（跨设备）与设备审批）、`归档会话`、`插件`（双栏，Yuri 插件固定全局作用域）。
  - **AI 与模型**（`ai`）：`提供商`（双栏）、`默认与摘要`（`settings-defaults.tsx` 合并全局默认模型/思考/智能体与智能摘要）、`记忆`（`settings-memory.tsx`，集中承载自动记忆全局开关、提取模型选择与内嵌运行控制台；未配置前以大插画与简短说明引导开启）、`行为与提示词`（回复风格 + 全局 `AGENTS.md` + 底部内置任务提示词入口）、`智能体`（双栏）、`助理`（桌面双栏 `DesktopAssistantsSettingsPane` / 移动 `AssistantSettings`）。
  - **引擎与系统**（`engine`）包含 `Yuri 全局配置`（`settings-opencode.tsx` 通过 `/api/config/global/yuri` 编辑 `yuri.jsonc`，并保留 MCP 状态与启停、添加操作）和 `关于`（版本更新、Beta 通道、诊断日志与本地缓存清理）。
  - 桌面全局配置页常驻保存按钮。JSONC 有语法错误时禁用保存，编辑器标出首个错误，并显示行号、列号与原因。点击提示定位到错误。编辑器聚焦时，⌘S 或 Ctrl+S 保存有效改动，校验失败时定位到错误。提示不包含配置原文。
- 项目设置不再占用全局 Settings 导航，统一通过侧栏项目右键菜单（桌面端弹出聚焦单栏液态玻璃窗口，不展示全局设置导航与全项目列表）及移动端项目卡片菜单直达对应项目的 `projects` 编辑器；旧路由（`appearance` / `chat` / `sessions` / `mcp` / `global-config`）由 `normalizeSettingsPage` 与 `deepLinkSettingsPage` 兼容映射到对应新页；`archived-sessions` / `usage-insights` / `magic-prompts` 保留二级直达渲染而不占用设置导航。
- 普通分类和搜索入口默认使用全局配置。带目录的深链保留明确的项目作用域。MCP、Agent 和服务商共用右侧顶栏关闭键左边的 `SettingsSelect`。切换后回到目标作用域的列表，编辑中继续走原生未保存确认，待确认写入期间禁用切换。
- 插件固定使用全局作用域。列表和详情共用 `SettingsPluginIcon` 渲染注册表图标：有图时保持透明底（SVG 通过 `tintColor` 跟随主题前景色，位图保持原色），缺失或加载失败时回退为中性淡底占位与内置图标。桌面端设置顶栏的 `+`、重载、删除、重置等图标按钮统一通过 `SettingsHeaderIconButton` / `desktopIconButtonStyle('glass')` 渲染为 28×28 圆形液态玻璃按钮（macOS 26 原生 `glassEffect` + 透明底，非 macOS 桌面使用半透明磨砂圆钮，移动端继续沿用系统导航栏圆钮）。桌面端插件选项使用 NSH JSON 编辑器，保存仍使用原有 JSON 校验和写入流程。

## 用量与套餐页（`usage-insights.tsx`）

- 桌面端费用为零且有 Token 消耗时默认选中 Token，手动选择指标后以用户选择为准。双栏布局下，服务商不超过 3 个时项目排行紧接服务商排行，右侧展示趋势。
- 桌面端多列额度卡按保存的顺序依次排入当前最短的列，同高度时从左到右。以原生实测高度为准，账号展开和窗口缩放只改变位置，不写入排序。
- Android 用量页采用紧凑字号，继续响应系统字体缩放。用量 Tab 的画布和滚动层延伸至透明状态栏下方，顶栏负责安全区留白和滚动渐隐。
- 分段切换：顶部分段胶囊固定浮于两页之上，内容区采用原生横向分页 `<Scroll horizontal pagingEnabled>`，左右滑动即可在「用量统计」与「套餐额度」间 1:1 跟手切换，分段滑块通过 `scrollValue` 同步移动并在停稳后提交状态与触觉反馈；两页各自保持独立纵向滚动并与顶栏折叠平滑过渡。柱状图与热力图全览模式通过 `panActivation` 优先接管图表内横向滑选，放大热力图由内层横滚接管，其余区域左右滑动直接切页。
- 「统计」在移动端并排展示花费和 Token，桌面端还提供会话和轮次两张指标卡。花费图标跟随币种切换。切换指标同步更新趋势和排行。服务商使用固定品牌渐变和原色图标，点按后查看该服务商下的模型。消耗分布可展开查看堆叠图，热力图保留全年横滑和按日查看。
- 移动端「统计」只在时间范围旁提供币种选择。右上角筛选按钮打开 `NativeSheet`，按服务商或项目筛选，选中后收起，已选条件可在页内清除。「剩余」顶栏只提供刷新和设置。指标卡使用中性底色，当前指标反色显示。卡内折线四周留白，服务商品牌色保留在排行中。点服务商排行后在 `NativeSheet` 中选择模型。用量设置只保留自动刷新和刷新间隔，刷新间隔使用 `SettingsSelectRow mobileSheet`。时间范围、剩余与已用保持行内分段切换。
- 币种由 `usage-currency.ts` 统一持有，默认随语言（中文为人民币），用户选择与语言默认不同时写入 `Storage`（`yuri.mobile.usageCurrency`）并同时作用于本页和底部 `UsageDockBar` 的金额。
- 数据缓存优先：`usage-insights-cache.ts` 按规范化 Host 身份（远程项目会话按 `(connection, remote)` 独立隔离）在设备上保存最近几组统计结果（按请求参数区分）和单一共享套餐额度 SWR store，桌面顶栏速率限制弹层（`DesktopServicesPopover`）、用量与套餐大面板（`DesktopUsageView` / `UsageInsightsPage`）、对话信息半浮层（`ChatSessionInfoSheet`）与设置用量页（`SettingsUsage`）共用同一份内存订阅与本地缓存（10 秒内存新鲜期，磁盘恢复仅作首屏 seed 不计入 fresh，授权退役时同步清理）。进入页面、打开弹层或切换范围/筛选时，先显示保存的结果，再按需后台向 Host 重新请求；全量与单账号 Magpie 刷新即时合并并跨入口同步；只有完全没有缓存时才显示加载圈。底部用量球启动时预读同一份缓存，没有新数据前先显示上次的今日花费。
- 「剩余」按服务商排列账号卡片。桌面端用底色和留白区分服务与账号，不加边框或分隔线。主额度用通栏进度条，短期或更紧张的额度与重置时间同行。移动端保留主圆环和短横条。颜色始终按剩余比例计算。展开可查看窗口、重置时间、节奏与模型。设置列表使用品牌图标和名称，拖动列表或账号卡片均调整整组服务的顺序，账号顺序由上游决定。已配置且开启显示的服务优先排列。已关闭和未设置的服务放在末尾，可进入详情重新开启，不参与拖拽。
- 手机额度卡收起时使用 52pt 圆环，服务名和账号副标题各占一行，更新时间与明细入口同行。账号为 UUID 且有可读别名时优先显示别名，展开后显示完整来源和账号信息。
- 同一来源下同一服务的多个账号共用一张卡片和一个拖拽手柄。每个账号单独显示身份、套餐、缓存状态和更新时间，分别刷新和展开明细。不同来源的同名服务分别展示。
- 拖动额度卡片或设置中的服务排序手柄时，靠近可视区域上下边缘会自动滚动。手指停在边缘时继续滚动，返回中间或松手时停止。落点包含原生滚动实际移动的距离，松手后只保存一次。

参考页面：`settings-design-fixture.tsx`。`settings-design.test.ts` 使用 NSH headless 引擎验证 350pt 布局，以及 402pt iOS 模式下的两个 radio、checked/disabled、分段边缘与左标签交互。UIKit 后续复测以两个独立 AX 节点的 frame 为准；从计数 0 开始，点击 On、On、Off、左侧标签，预期计数依次为 1、1、2、3，点击下方禁用分段仍为 3。
