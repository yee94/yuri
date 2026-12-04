# Native Setup Tour 装配与验收合同

## 状态：独立模块已提供，尚未完成手机 1:1 验收

本次维护 `setup-tour*.ts*`、本文，并在 main 明确 handback 后独占完成 `application.tsx` 的主装配。未修改 state/runtime/settings owner、Swift、`nsh.json` 或共享字典。源码已挂载实际 App；fake Host 与静态 bundle 不等于真实 Host 成功或 UIKit/录音/手势验收。

### 当前源码基线

- `packages/ui/src/components/onboarding/SetupTourHost.tsx`：当前手机通过 `MobileApp.tsx` 的 `<SetupTourHost autoStart={false} />` 显式重新打开，不照搬 desktop 的无项目自动打开策略。
- 引导是 **模型 → 扩展工具 → 语音** 三步。历史导入已从产品中移除，不要加回步骤、后台任务入口或任务页。
- Magpie 推荐卡使用既有品牌 SVG/说明，选择后直接保存 `opencode-magpie-plugin`，不在 Tools 重复选择。Tools 初始选择与 Web 一致为 Eficy/profile，只有显式“保存并继续”才写入。
- Provider 入口使用当前六家 Web 选项和仓库原始品牌 SVG。豆包使用原始 `doubao.svg`，在 ASR/TTS 服务介绍中置首。不生成、不临摹图标；测试中的 synthetic metadata 不是生产 artwork 验收。

## 文件与 owner

| 文件 | 职责 |
| --- | --- |
| `setup-tour-core.ts` | Host-scoped 纯控制器、三步、选择/草稿、只读刷新、插件配置 ACK/未知结果日志、显式下一步/稍后 |
| `setup-tour.tsx` | `createNativeSetupTour` 构造工厂、`NativeSetupTourPage`：一个系统 NavPage、品牌入口、元数据/README Sheet、Liquid Glass footer |
| `setup-tour-voice.ts` | 豆包本地推荐草稿；复用 `createSettingsVoiceConfirmation` 的唯一写入/凭据/回读实现 |
| `setup-tour-details.tsx` | 独立详情路由；复用现有 Provider/Integration/Voice 页面及 `SettingsVoiceTests`；豆包表单与脏稿返回确认 |
| `setup-tour-test-host.ts` | 仅内存的严格 fake Host，不是发布桥/服务，不接触网络、文件配置、安装或麦克风 |
| `setup-tour-core.test.ts` / `setup-tour-production.test.ts` | 真实控制器、准备后的严格 Host bundle、真实 `runtime.bindRequest` 和 TSX 事件闭包测试；不使用 NSH 引擎 |
| `setup-tour-progress.ts` / `setup-tour-application.test.ts` | Host 分区的普通 Storage step/dismissed、实际 application 命令/返回/精确关闭与 reopen 回归 |
| `application.tsx` | `projectSearchCommands` 显式 `setup-tour` 命令、实际焦点目录、单 NavStack 路由、确认 foreground operation 恢复、README 安全路由与豆包 recognition adapter |

原生声明当前没有独立 `Form` 组件。表单复用 NSH 现有 `SettingsGroup`、`SettingsInput`、`SettingsChoice`，不是 HTML Form/WebView。NSH `Button` 用受支持的 `selected` 表达可访问选择状态，不使用不支持的 `accessibilityState`、cast 或忽略类型检查。

## main 最小装配接口

1. 实际打开 Tour 的动作中构造一次 `createNativeSetupTour({ directory, step, onMove, onClose })`，并由该 route owner 保留 controller。
   - 工厂在**构造时**捕获 `captureHostOperation()`，稳定 display identity 为 Host ID/origin/authorizationID，operation 内含 immutable scope/generation/request/current。
   - 不在 onPress/Retry 偷换 sender。普通 hide 只撤需求；同 Host 新 foreground lease 由根 `createPageOperations` 确认后显式 `replaceLane(operation)`。旧异步仍固定旧 sender/ticket，不能在 await 后借新 lane。
   - 底层 sender 使用 `bindRequest(scope)`；旧 global request 只能兼容 GET，不能成为写入兜底。
2. 在当前 `NavStack` 直接挂 `<NativeSetupTourPage controller={tour} active={真实顶层且前台} ... />`。不要再外包一层 NavPage，不创建第二个导航栈。
3. `onOpenDetail(detail)` push 一个 sibling `NativeSetupTourDetailPage`，传原 directory、现有 SettingsCallbacks、真实顶层 active。
   - `{ kind:'provider', providerID }`：现有 `SettingsIntegration`，包括 key/form/OAuth/command/external 等原 owner 能力；目录完整传递。
   - `{ kind:'provider' }`：现有 `SettingsProviders` 目录，自定义 Provider 仍为首入口。
   - `{ kind:'voice', section:'asr'|'tts' }`：现有 `SettingsBasics` 的 Voice owner，携带 `voice.sttProvider` / `voice.voiceProvider` target。现有页面仍是完整 Voice 表单，不宣称已经拆成与 Web 完全相同的独立段布局。
   - `{ kind:'voice', section:'doubao' }`：本模块豆包凭据/TTS 资源与 speaker、自定义 ID、ASR 资源、context 表单。GET 只预填本地草稿；Save/音频 Test 才进入现有 Voice 确认 owner。
4. `NativeSetupTourDetailPage.onComplete` 接 `tour.completeVoice()`，由 `onClose` 一次性关闭相关 Tour 路由。它只在同 Host 的 Voice 步骤有效，允许显式已确认详情在 Tour 被覆盖时完成。
5. application 的 `SetupTourDetailRoutePage` 已注入**现有** `createSettingsVoiceRecognitionAdapter`：真实 capabilities、typed `expectedHost: operation.scope`、page/operation current fence、hide/换 lane/dispose 清理。`asrReady` 等真实 capability 完成才挂 tester，避免初始 null 被永久捕获。真正 unsupported 时保留 unavailable，不替代设备听写；TTS/ASR 均复用 `SettingsVoiceTests`，构造/打开不会合成或录音。
6. `onOpenReadmeLink(url)` 接现有资源/链接导航 owner。README 使用 `TextView links="report"`，不让任意相对路径、Host-local 地址或其他 scheme 绕过现有授权/Relay 处理。没有该回调时点击明确显示错误，不暗中用浏览器兜底。
7. application 按稳定 Host/origin/authorizationID/directory 保留 Tour display owner，close/explicit reopen 使用同一 controller 的 `reopen()`，保 step/provider/plugin selection/preview/ACK/unknown journals。`setup-tour-progress` 仅把 Host 分区的 `{step,dismissed}` 存普通 Storage，没有秘密或 operation lease。不能用步骤/epoch/lease key dispose 重建 owner。
    - `replaceLane(operation)` 是确认新 operation 后的窄 seam：只替换 operation 并刷新 plugin/config metadata，不自动重放 plugin POST。
    - 旧 sender 的 late ACK/错误/finally 不能改新 lane 的日志或忙碌 gate。真正 Host/origin/authorizationID 变化永久退役旧 owner，不能借同名 Host 重新激活旧日志。
    - Voice 表单复用现有 `createSettingsVoiceConfirmation.replaceLane`，保留草稿与 pending secret journal；豆包已配置但未重输 key 时只保存所选公开设置，不补发 secret。

`onOpenReadmeLink` 必须沿既有安全资源/Relay link 路由。Provider/Voice 的 `SetupTourDetail` 联合类型、详情组件 props 及 `onComplete→tour.completeVoice` 遵循前面的接口。手机保持 `autoStart=false`，不添加项目为空自动弹出引导。

### 原生材料、图片与生命周期

- Tour 内容为普通 token 化卡片；仅 footer 一个系统 `glassEffect:'regular'` owner。README 为原生 Sheet，关闭/系统返回不进入 WebView。
- 当前元数据名称、description、icon、README、version 按 Host registry 返回直接显示，不从包名生成另一套介绍。缺失/失败显示正式本地化错误并保留可用快照。
- 原始品牌 SVG 是本地 import。开发者 `metadata.icon` 直接交原生 Image；真实远程图与 Host 相对认证图片的加载尚需 main/资源 owner 证明。不得用假图/首字母卡片冒充成功，也不得自行在 URL 拼接凭据。
- `onMove/onClose` 是 main 导航/偏好接点，不代表服务端配置成功。失败保留当前 step、选择和草稿。
- 只读加载与写入 busy 分开：初始 GET 卡住也能“稍后”、切步骤或系统返回。旧步骤结果被 turn fence 丢弃。真正写入期间阻止重复提交和离页。

## Host 协议与确认语义

### 插件与 Provider

- GET `/api/config/plugins?directory=…`，复用 `readSettingsCollection`，区分 entries/files；版本化 npm 包复用 `splitPluginSpec` 排重，不把本地文件当 npm 包。
- GET `/api/config/plugins/registry?specs=…&details=true&directory=…`，只查询两项 Tools 包的真实作者元数据。
- 显式提交复用 `settingsMutation('plugins', …)`，POST `/api/config/plugins/entry?directory=…`，body 只有 `{spec,scope:'user'}`。认可实际 Host `success:true` 后再 GET 确认配置项。
- 不调用 install/reload/check/update，不等待模型就绪。OpenCode 后台加载拥有后续安装/激活。
- `$schema/lsp` 的唯一补默认 writer 是 `packages/web/server/lib/opencode/plugins.js#createPluginEntry`：`{ $schema:…, lsp:true, ...existing }`，既有显式值优先。Native 不 PATCH 整份配置、不重复实现文件写入。fake 的 round-trip 与静态源码断言不替代真实文件写入验收。
- 其他 Provider 继续时 GET 当前 scoped provider catalog，拒绝 partial/没有模型的目录；不把失败当权威空集合。
- 每个包单独保留 confirmed/unknown 日志；部分失败不阻止另一包成功。ACK 后 GET 失败或 ACK 后列表暂缺，只重读，不重放 POST。未知传输结果也只 reconcile；明确 4xx/`success:false` 才可由用户显式再次提交。缺失权威证明时保持未完成，不猜测安装失败。

### 语音

- `/api/voice/settings` GET/PUT 完全复用现有 Voice confirmation owner 和公开 settings parser。
- 只有显式打开推荐表单后，才本地草拟 `voiceProvider/sttProvider:'volcengine'`、`dictationEnabled/showMessageTTSButtons:true`，打开/恢复从不自动 PUT。
- 未配置且没有真实输入 key 时阻止 Save。既有 configured 不回填 mask 作为 key；关闭 owner 清理 secret 草稿。
- 已 ACK 但回读失败保留草稿和日志；Retry/Save 只走同一 captured sender 的 GET 确认 lane，不能再次发送 secret。
- TTS resource/voice 复用现有 catalog。ASR 四项与 Web 的 `VolcengineSpeechSettings` 相同，保留未知已有 ID；播放/录音仍由既有原生 Voice test/recognition owner 处理。

## 文案与未验证项

全部可见普通文案复用现有正式十语 key（`tour.*`、Voice/Settings/common keys）。README、包名、Provider 名、资源 ID、错误码是原始技术/作者内容。

### 可复现离线检查

```sh
node_modules/.bin/vitest run --config packages/nsh/vitest.config.ts packages/nsh/setup-tour-core.test.ts packages/nsh/setup-tour-production.test.ts packages/nsh/setup-tour-application.test.ts
```

production test 在内存准备实际 fake Host 的 Bun bundle，以无 fetch/URL/WebSocket 的 Node VM 执行；真实 `runtime.ts.bindRequest(scope)` / `bindRawRequest(scope)` 再接严格 fake。拒绝未知 native 调用、错误方法/路径/query、额外字段、错误 scope/lease、未同意写入及音频/安装等越界请求；假任务仅在严格合成 Host 内处理。TSX 测试只执行真实事件闭包，JSX 节点作为 inert 数据记录，不是 NSH 替代渲染器。类型测试使用本仓库生成的原生声明检查完整依赖闭包，不过滤其他 owner 的错误。

未执行：真实 Host、网络请求、插件安装、计费操作、录音/合成/播放、NSH 引擎、UIKit/设备、主应用构建、Git、依赖安装。`dead-code` 脚本依赖 `bunx knip`，本地没有 knip executable；遵守本次禁网络/禁依赖而未执行，不把缺少装配导致的未引用导出当作已验证死代码结论。

源码已装配实际 `App.tsx`。ACK/unknown journal 在同进程稳定 owner 内保留，尚未实现跨进程 journal 持久化。三步全部页面/弹层、真实 direct/Relay Host、作者图片、键盘、系统返回和 UIKit Liquid Glass 的实际验收仍未完成。
