# Android Host

`com.yee94.yuri.nsh` 的 Android Host，与 `packages/nsh/ios/*.swift` 对等移植。
一个 `AndroidManifest.xml`、一个 `MainActivity`、一个 `com.longbridge.nsh.NshView`
引擎；TSX 层（`App.tsx` 等）不改，`nsh.json` 不改。

## 构建

前置：

- Android SDK：`platforms/android-35`、`build-tools`（含 `aapt2`、`d8`、`zipalign`、`apksigner`）、
  `platform-tools`（可选，安装用）。`ANDROID_HOME` / `ANDROID_SDK_ROOT` 或常见安装位置。
- JDK 17+（`javac --release 17`），`JAVA_HOME` 或 PATH。
- NSH distribution：`embed/android/nsh.aar`（`NSH_DIST`，默认从 `NSH_BIN` 推导）。
- `nsh` 可执行文件（`NSH_BIN`，默认 PATH），用于把 TSX 编译成 `bundle.nshc`。

```sh
export NSH_BIN="/path/to/nsh/bin/nsh"
export NSH_DIST="/path/to/nsh"        # 含 embed/android/nsh.aar
export ANDROID_HOME="$HOME/Library/Android/sdk"

bun run --cwd packages/nsh android:build
```

产物：`packages/nsh/.nsh/out/YuriNative.apk`（debug keystore 自动生成于
`~/.android/debug.keystore`）。构建证据：`.nsh/out/android-evidence.json`。
可用 `NSH_ANDROID_BUILD_OUTPUT` 指定独立的构建输出目录。
脚本直接调用 SDK 工具，无 Gradle、无 Kotlin。
使用 `node packages/nsh/scripts/build-ota-sdk.mjs android` 从当前锁定的 NSH 提交生成的 SDK 在原生层包含以下 Android 性能与交互补丁。
- `Mounter` 不再为任何 View 创建 `Backdrop`（`backdropFilter` 不生效），且强制 `decor.continuous = false`（禁用 `borderCurve: 'continuous'`，统一走硬件 `ViewOutlineProvider` 避免 `Box.drawInCorners()` 多遍离屏角区裁剪）；`Effects.read` 在完整读取协议字节后过滤所有 `blur > 0` 的模糊 `boxShadow`（保留 `blur <= 0` 的硬边焦点环如 `focus-visible:ring-*`）并清零 `filter: blur(...)` / `drop-shadow(...)`（保留色彩 `matrix`）。
- `ScrollBox` 在 `setContentSize` 尺寸未变时跳过冗余 `layout()`，且惯性滚动不再使用逐帧重绘的 `Glide` 循环。
- 多档底部 `Sheet` 与其纵向 `ScrollBox` 在原生触摸处理中交接。上滑先展开面板，再滚正文。下滑先滚回正文顶部，再收起面板。同一次拖动可跨过边界，停靠和关闭仍由 `Sheet` 处理。
- `StackBox` 支持对标 iOS 26 的全内容区跟手右滑返回：任意二级页在允许侧滑（`popOnSwipe !== false` 且 `popOnBack !== false`）且无弹窗、无文本选区、无 JS responder / 向右 `panActivation` / 聚焦输入框 / 滑块 / 未到最左端的横向滚动容器拦截时，可在页面内容区任意位置单指水平右滑 1:1 拖动上层页面（下层视差滑入，并用纯色矩形绘制随进度淡出的轻量分层遮罩与左边界细线，无模糊与离屏缓冲）；松手按位移（≥ 30% 屏宽且无明显左向反甩）或向右轻甩速度（≥ 600 dp/s）完成原生退栈，否则平滑回弹，且与系统边缘 Predictive Back 和左滑会话切换器互斥无冲突。
- `nsh-engine` 在 Android 适度提高引擎线程优先级（`nice -4`），`nsh-core` `List` 在快速滚动时优先补齐视口缺口并限制前瞻挂载上限（急迫 3 行/帧、平稳 1 行/帧），降低长对话向上惯性滚动（fling）掉帧。
- `nsh-base` `Sheet` 在非最大停靠档位（如 72%）落位后为 body 设置 `settled_bottom_inset`，拖动与弹簧期间以及最大档位（98%）保持为 `0`，使多档半浮层（有无 `footer` 均适用）在低档可滚到末尾、高档滚到底无额外空白，且拖动过程零重排。
- 全仓静态守卫：`android-surface-cost.test.ts` 拦截未对 Android 排除的模糊效果、连续圆角、内联 `boxShadow` 与 Tailwind `shadow-*` 模糊阴影类；`list-perf-guard.test.ts` 守卫全部生产 `<List>` 禁止在 cell 内使用破坏复用的单元素 `<Each of={[...]}>` 且要求带 `onScroll` 的 `<List>` 显式声明 `scrollEventThrottle`。
NSH 0.8.0 自带单图元透明度优化，半浮层的单色遮罩由 HWUI 直接应用淡入淡出的透明度，省去全屏离屏缓冲。
同一 SDK 提供系统文件选择器与宿主内预览弹窗的生命周期接线。`MainActivity` 将原生 `ForegroundHold` 同步传递给 `NshView`：系统选择器（`ForegroundHold.Token`）覆盖主 Activity 时保留原草稿和选择操作；Activity 内的原生全屏预览 Dialog（`ResourceBridge` 音视频/PDF/SVG 预览、`ResourceWebPreviewBridge` HTML 预览，通过 `ForegroundHold.WindowToken`）在 Activity 仍处于前台（`visible`）时保持 `NshView` 生命周期为 `active`，避免窗口失焦触发 `lifecycle()` 切为 `inactive` 导致预览闪退，同时不拦截真实的 `onPause()` 退后台停止播放与租约退役。验证系统选择器与原生预览时使用含此接线的 SDK 构建 APK。
二维码解码使用已有的 `libs/zxing-core-3.5.3.jar`，构建脚本离线校验固定 SHA-256 后参与 javac/d8。Camera2 分别选择 `SurfaceHolder` 预览流和 YUV 解码流，预览固定相机缓冲区尺寸，按传感器和屏幕方向等比居中裁切。`QrZxingDecoder` 在设备端读取最新亮度帧，只识别 QR，不将二维码内容写入日志。

APK 内容：`classes.dex`（本包 Java + `nsh.aar` 的 `classes.jar`）、
`lib/<abi>/libnsh.so`（来自 `jni/`，store 不压缩）、`assets/nsh`（TSX bundle）、
`assets/terminal-ghostty*`（离线终端资源）、`res/`（图标与启动页）。

系统开屏与应用内连接加载共用整窗中心的 120×120dp Logo 画布。Android 12 起在系统开屏图标画布内留透明边距，系统开屏退出时直接交接首个应用画面。旧版本的启动窗口背景用相同尺寸，应用内容沿用 NSH 的安全区处理。

## Android 应用内玻璃

`android-glass/AndroidGlass.java` 统一选择 `Provider`，管理挂载、尺寸、主题、回退与解绑。`origin-os/` 和 `hyper-os/` 各自拥有系统调用和失败清理。宿主在启动时发布 `androidGlass`、`glassMotion`、`headerBlur` 和 `glassFusion`，控件按能力选择。新系统在此注册材质实现、检查设备与实际接口、配置底色和轮廓，再把源码加入 `scripts/build-ota-sdk.mjs` 和 JVM 测试。缺少能力时使用原有 Android 表面。

`GlassMotion` 在已有 View 上更新缩放和横移。底栏按下目标为 1.03，横移目标上限 4 dp，刚度 800、阻尼比 0.55。独立输入底板缩放目标为 1.015。按住静止后停止帧回调，松手、取消和多指回弹，失焦或解绑立即复位。系统减少动态效果时保留静态材质。设置中最多八项且无搜索、分组的选项使用锚定菜单，其他选择器沿用原有面板。

同机对照时固定刷新率，预热同一组相邻标签，在每个应用前台分别执行 `sh android/tests/compare-glass.sh 包名 起点X 终点X 底栏中心Y`。通讯录、应用商店和 Yuri 的包名分别为 `com.android.contacts`、`com.bbk.appstore` 和 `com.yee94.yuri.nsh`。保持相同横移距离，比较五次滑动的帧间隔分布、耗时 P95 和超出截止时间的比例。启动 Yuri 时传 `--ez yuri.glassMotion false` 可对照关闭按压动效的表现。不同刷新率或不完整的帧记录不能证明性能持平。

### HyperOS 柔光玻璃与渐变模糊

小米、Redmi、POCO 设备（手机、折叠屏展开态与平板）在 `XiaomiMaterial.supported` 找到原生模糊接口且系统未关闭高级材质（`persist.sys.background_blur_supported`、`Settings.Secure.background_blur_enable`、`material_style`，带 3 秒 TTL 缓存）时声明 `host.params.androidGlass`。控件共用 `androidGlass`，液态融合仍仅由 `glassFusion` 控制。圆角由 NSH 的硬件 outline 提供，非顶栏控件要求圆角半径大于 0。

- **双材质路径**。支持 HyperOS 4 Bionics 接口（`setMiViewMaterialType` / `setMiGlassSdfMaxSize` / `setMiGlassBlurRadius` / `setMiGlass`）且系统未切至经典模式时，走柔光玻璃路径。按屏幕密度换算物理像素模糊半径（small `16 dp`、big `40 dp`），使用 [HyperLight 参数表](https://github.com/KiminonawaResa/HyperLight/blob/main/HyperLight%20SFG%20API/SOFT_GLASS_API.md) 中的 42 槽光学参数。浅色控件与菜单将亮度曲线权重、亮度偏移和高亮压暗强度设为零，保留折射和边缘高光。深色保留亮度曲线和高亮压暗，清零固定白内层并降低方向光高光。支持时启用 `setMiBackgroundBlurEnhanceFlag(8192, 12288)` 圆角增强。无柔光玻璃接口或系统选用 `material_style == 0` 时，自动走 Classic 原生高斯模糊（`setMiBackgroundBlurRadius` 按 `32 dp` 换算并启用 `(4096, 12288)` 增强）。
- **渐进式顶栏模糊**：`HyperHeader` 在 `setMiBackgroundBlurType` 与 `setBackgroundGradientBlurParams` 可用时声明 `host.params.headerBlur`，以无色模式从顶部 `min(18 dp, 0.45h, 120 px)` 线性渐变为底部 0 模糊，调用失败自动回退原渐隐遮罩。
- **底栏原生透镜滑块**：`HyperSlider` 在 Bionics 柔光玻璃可用且启用动效时声明 `host.params.glassSlider`。静止不绑定材质，按下时单次绑定清透高折射玻璃并开启硬件圆角裁剪，复用单份 42 槽数组在 60 ms 内淡入折射（深色柔化边光），横拖期间仅更新视图位移与缩放，松手 40 ms 消退折射、280 ms 清理材质并恢复底板与裁剪状态。
- **菜单原生弹簧展开**：`HyperMenuMorph` 在 HyperOS 模糊或柔光玻璃可用且启用动效时与 OriginOS 共用 `host.params.menuMorph` 与 `GlassMenuMorph` 契约。HyperOS 无公开的多形状液态 SDF 融合接口，直接在菜单自身的 `XiaomiMaterial.applyMenu` 视图上以单帧时钟执行 280 ms 锚点弹簧展开（Bionics 柔光玻璃采用 `20 dp / 48 dp` 模糊并在展开期间复用单份 42 槽数组叠加折射与边光脉冲、落位归零；HyperOS 2/3 经典高斯模糊采用 `36 dp` 且零 `setMiGlass` 调用），叠加 Android 12+ `RenderEffect` 内容去模糊与覆盖角位按钮隐藏/恢复，不向 NSH 根容器插入额外托管外视图，仍保留四分之一主题底色护字与关闭窗口传递。真机观感与帧耗时仍需在小米手机上实测。

客户端始终关闭窗口模糊传递，保留四分之一主题底色保护文字，避免 HyperOS 原生材质叠加后发灰。调用异常或明确返回 false 时成对清理材质、模糊与增强标记并恢复实底（不向 `setMiGlass` 传空数组）。系统静默忽略调用时无法通过返回值确认像素效果。独立验证程序 `MiProbe` 展示接口就绪状态与当前模式，对比原图、应用内配置和开启窗口传递的参考配置，真机效果及帧耗时仍需在小米手机上实测。

### OriginOS 7 接口与使用范围

| 系统能力 | 客户端使用位置与限制 |
| --- | --- |
| `setMaterial`、`setMaterialRegion`、`setMaterialBlurRadius`、`setGlassEffectCustomized`、`chooseMaterialBlurIteration` | 输入框、浮动按钮、底栏、顶栏和搜索使用 409/411 应用内采样（模糊 0.024、折射 120/32、迭代 3、G2 连续圆角、`setMaterialFPS(60, true)`、`setMaterialForceUpdateBg(false)`）；弹出菜单沿用已验证的 409/411 应用内采样并提高模糊（0.06）与折射（135/48、迭代 3、60 fps），生效时隐藏兜底实底和细边。保持独立实底回退。 |
| `setMaterialAlpha`、`setMaterialUpdateSuppressed`、`setGlassEffectInnerStrokeLight`、`setGlassEffectHighInnerStrokeLight` | 常规玻璃控件保持 `alpha=1`，在被覆盖页/隐藏标签或完全透明时通过 `setMaterialUpdateSuppressed(true)` 暂停底层更新；顶栏按滚动透明度同步 `setMaterialAlpha` 并在 `<= 0.01` 时抑制模糊。深色悬浮外壳采用 0.14 内沿细边光（宽 2、饱和度 0.64），弹出菜单深色采用 0.28 内沿细边光（宽 2、饱和度 0.5），按下时的底栏透镜独立控制内沿光和窄高光。 |
| `setMaterialCustomized`、`setMaterialGradientAdd` | 顶栏使用无色蒙版，模糊半径 0.05、饱和度 0.4、迭代 3、60 fps，按通讯录 VTargetTopBarBase 曲线（y={0.62,0.86,0.86,1.0}、alpha={1.0,0.45,0.45,0.0}）向下减弱，并随页面滚动平滑同步 `setMaterialAlpha`。调用失败保留原渐隐。 |
| `setGlassEffectTimelineEnable`、`setGlassEffectTimelineLight`、`setMaterialBackgroundScale` | 已定位，未在触摸路径上启用光照或取样缩放。 |
| `setLiquidFusionEnabled`、`setLiquidFusionParams` | 顶栏和搜索按住时融合，松开、取消或切后台分离。弹出菜单由 `GlassMenuMorph` / `OriginMenuMorph` 在菜单自身视图上以单帧时钟执行锚点弹簧展开（叠加 Android 12+ `RenderEffect` 内容去模糊与覆盖角位按钮隐藏/恢复），不向 NSH 根容器插入额外托管外视图。失败时回到独立玻璃。 |
| `setLiquidFusionScaleX/Y`、`setLiquidFusionLightParams`、`setLiquidFusionShadowParams`、`setLiquidFusionCornerSmoothTransition`、`setLiquidFusionSuperEllipseTransition` | 发现了形状缩放、光影和连续圆角参数。当前没有适配各 ROM 的可靠数组和默认值证据，保留系统预设。 |
| `setGlassEffectLensRefraction`、`setGlassEffectDispersion` | 仅在底栏交互透镜中启用。原生视图缺少接口或调用失败时，回退到选中底板横移。 |
| `setGlassEffectDispersionSaturation`、`setLiquidGlassRimLight` | 未启用额外色散饱和度和传感器边光。 |
| `setMaterialMaskColor`、`setMaterialColorGain`、`setMaterialGradient`、`setVibrancyEffect` | 颜色与蒙版控制需要针对主题验证。保留现有文字对比度与菜单底色。 |
| `VLiquidSpringAnimationHelper`、`TouchLightEffectDelegate` | 所查固件中构造与触摸入口标记为 `BLOCKED`。系统应用的整套物理弹簧及点触光未接入。融合与菜单变形进度由 Android 单一 `Choreographer` 驱动。 |

Android 16 及以上的 vivo 设备（手机、折叠屏展开态与平板，排除 iQOO）检查原生材质接口。`regular interactive` 表示底栏外壳，`clear interactive` 表示输入底板，`clear` 表示顶栏模糊。共享触摸观察器只接收已分派的手势。菜单按组使用单块材质，列表行与历史删除按钮不单独创建玻璃。

`scripts/build-ota-sdk.mjs` 将玻璃请求写入 Android 圆角标记的第 1 位，并在 `Box.onVisibilityAggregated` 与 `Box.setAlpha` 中同步 `AndroidGlass` 可见性与透明度。`android-glass/origin-os/VivoMaterial.java` 浅色 409、深色 411，固定 `contentType=1`，设置局部圆角区域、模糊半径 0.024、折射强度 120、范围 32、`chooseMaterialBlurIteration(3)`、G2 连续圆角、`setMaterialFPS(60, true)` 与 `setMaterialForceUpdateBg(false)`。模式 2 可能采到桌面壁纸。解绑或部分失败时调用 `clearMaterial()`，仅完整应用后保留一半主题底色。`AndroidGlass` 在挂载、几何、可见性、透明度和主题变化时同步，被覆盖页面或隐藏标签自动通过 `setMaterialUpdateSuppressed(true)` 停止模糊更新，切回前台立即可见。顶栏背景单独使用系统渐变模糊（`y={0.62,0.86,0.86,1.0}`、`alpha={1.0,0.45,0.45,0.0}`、迭代 3、60 fps），并在顶部 `alpha <= 0.01` 时置零并抑制模糊。

`glass-surface.ts` 给悬浮按钮、顶栏与附件菜单、全局搜索框和选中分类请求原生材质，项目卡片保留实底。`NativeActionMenuButton` 统一承接任务/项目视图的会话、项目、Worktree、远程列表、计划任务及设置行的 `...` 菜单：全部移动端（iOS/iPad 与 Android 手机/折叠屏/平板，含宽屏侧边栏）统一使用 `NativeSheet` 半浮层，仅 PC 桌面端使用锚定 Liquid Glass `<Menu>`。会话顶栏的渐隐层覆盖标题和副标题，避免正文透出干扰阅读。顶栏和搜索行按住时融合，松开、取消或切到后台时分离。附件菜单从左下角展开。`NativeComposerChrome` 收起态由紧凑输入胶囊自身持有 `androidChatComposerSurface(false)` 原生材质（避免叠加交互玻璃透镜拦截按住说话的首个触摸），展开编辑态由独立 `AndroidComposerGlass` 承接，并在隐藏、录音、按住说话或离页时释放紧凑胶囊材质。全屏编辑由编辑器自己管理底色。运行 `sh android/tests/vivo-material/run.sh`、`nsh test tests/vivo-composer/input.test.tsx` 和 `nsh test tests/vivo-tabs/drag.test.tsx` 分别验证接口、输入和手势。

OriginOS 会话顶栏的返回、标题胶囊与菜单按钮各自保持独立原生玻璃（按压时圆形图标按钮以 `1.16×`、胶囊以 `1.06×` 弹性膨胀，与 OriginUI `VLiquidConfig` 对齐，不再在按下时挂载融合层替换独立玻璃）；搜索行仍保留按压融合。弹出菜单以清透弹簧（`0.62×0.54 → 1.0`、`250ms`、无模糊糊脸 `RenderEffect`）展开，容器 `p-1.5` 内嵌同心圆角 `rounded-[18px]` 菜单项，按压呈柔和胶囊底色高亮。切页滑动期间保持顶栏渐变模糊常驻（不再在 340 ms 过渡期内回退实底或延迟弹出），仅 `androidMotionInFlight` 继续在切页与滚动期间暂停装饰性动效。

### OriginOS 底栏滑块

对齐通讯录 `VBottomNavigationView` / `SliderAnimatorEngine`：启用 OriginOS 原生滑块时外层底栏壳体保持稳固（不整体缩放或晃动），同时关闭底栏及其父行的 `clipChildren` / `clipToPadding` 让 `1.32×/1.35×` 液态透镜自然溢出边界（解绑时恢复）。跨项点按采用两阶段零弹跳临界阻尼弹簧——按住阶段 0.5 秒追随、松手阶段 0.3 秒利落落位，并将点击横移速度同步给透镜产生液态拉伸形变。横拖从当前按压偏置跟手起步（无起手跳变），松手立即锁定目标槽位并携拖动手势初速度以 0.3 秒临界阻尼无弹跳落位；点按与横拖全程均监听底板与透镜布局变化，在 JS 异步提交新标签位置时无跳变抵消坐标差，连点继承当前位置和速度。短点按至少保持 150 毫秒的按压阶段，取消时回到已选项，页面仍在松手时切换且横拖全程零 JS 回调。

滑块每次改变折射参数后，按 OriginUI 的顺序设置系统内沿光，再更新色散和透镜折射。内沿光峰值 0.79、宽度 4。深色额外叠加系统高光，峰值 0.45、宽度 2。两者跟随材质进入和消退，位置变化不会重设边光。若系统拒绝主边光，保留至少一半的选中底色。附加高光失败时仍保留主边光。

`glassSlider` 仅在 OriginOS 的独立透镜接口可用且启用动效时发布为真。底板在按钮下，透镜在按钮上。透镜材质在首次按下时绑定一次（启用 G2 圆角与 60 fps），60 ms 内进入折射和色散（折射 32/38，透镜折射 48）；按压目标横向 1.32、纵向 1.35，同时支持横拖速度形变（650 dp/s）与点击速度形变（3000 dp/s）。松手 40 ms 内消退折射，80 ms 后开始恢复选中底色，280 ms 归零全部光学参数并通过 `setMaterialAlpha(0)` + `setMaterialUpdateSuppressed(true)` 保留预绑定材质休眠（避免每次点击反复 `setMaterial`/`clearMaterial` 触发 GPU 预热抖动），缩放回弹落定后立即停止帧回调；解绑、尺寸/主题变更或厂商接口失败时完整调用 `clearMaterial()`。`GlassMotion` 只保留一个待执行的帧回调，静止时休眠。JVM 用例覆盖时序和调用次数，实际材质及帧耗时需在同一台 vivo 手机上对照通讯录验证。

## 布局

支持原生玻璃时，首页与宽屏主栏（`DetailPane` 中的助理、计划与用量页）滚动区延伸到状态栏后方。`ConnectedHomeTabs` 与 `renderDetail` 将顶部安全区传给各页的 `OuterHeader` 和首行内容，外层不再重复留白；宽屏侧边栏的显示与实例菜单复用 `NativeActionMenuButton` 统一半浮层。Android 用量页的分段栏随各自页面纵向滚动，横滑切换时保留各页阅读位置。

| 路径 | 内容 |
| --- | --- |
| `AndroidManifest.xml` | 包名、权限（含 `REQUEST_INSTALL_PACKAGES`）、`UpdateApkProvider`、`MainActivity`、`yuri://` 深链 |
| `src/com/yee94/yuri/nsh/` | 全部 Java 源码，包名 `com.yee94.yuri.nsh` |
| `res/` | 主题、启动页、图标 |
| `tests/` | JVM 单测（无 JUnit），用 `javac` + `java` 直接运行 |
| `../scripts/build-android.mjs` | 构建脚本 |

## 宿主调用

本目录负责的 Host 调用：

| 调用 | 说明 |
| --- | --- |
| `appearance.reset` / `appearance.apply` / `appearance.fonts.retry` | 语义色板整包校验、`cssVars` + 字体 token 覆盖、状态栏图标配色、字体投影重试；返回 `{...fontState, fontRevision, systemColorScheme}` |
| `native.clientMetadata` | 版本/构建 + 固定 updates 阻塞项，内容无关 |
| `native.diagnostics.status` / `setEnabled` / `append` / `export` | 有界内存 ring、内容无关事件投影、`ACTION_CREATE_DOCUMENT` 导出（有真实完成回调） |
| `navigation.anchor` | 唯一 surface 坐标；Android 无 AX identifier 时返回 `null` |
| `navigation.back` | 在前台触发 `NshView.handleBack()` 退栈，供自定义悬浮返回按钮复用原生 `NavStack` 返回流程 |
| `navigation.keyboard-handoff` | 窗口临时接管已可见的输入法，首条消息换页后由会话编辑器接管焦点 |
| `feedback.layout` | 只读顶部 inset/平台 Toolbar 几何 |
| `schedule.dateContext` | IANA 时区偏移与 DST transition，`java.time` |
| `runtime.pickAttachment` / `cancelAttachment` / `reconcileAttachment` / `acknowledgeAttachment` / `pendingAttachments` | `ACTION_OPEN_DOCUMENT`，普通会话照片和文件多选（最多 10 个），逐个校验并存入设备私有草稿目录，部分失败保留成功结果。Bot 继续用 receipt journal 与阶段 CAS。项目图标单选复用前台保留，读取不超过 5 MiB，直接返回选中的字节与类型 |
| `runtime.uploadStagedAttachment` / `previewStagedAttachment` / `discardStagedAttachment` | 普通会话只在提交时上传本机草稿附件，沿用 25 MiB 校验、SHA-256 和目标 Host 授权。图片预览读取本机缩略图，草稿移除后释放设备副本 |
| `camera.scan` | `QrScanner` 提供 Camera2 预览、取景框和左上角圆形返回。`backLabel` 从客户端字典传入。取消、权限和扫码结果仍交给原连接流程 |

注册的 NSH 原生组件：

| 组件 | Android 行为 |
| --- | --- |
| `yuri.datePicker` | `CalendarView` inline 单日期；严格 `yyyy-MM-dd`、周起始、min/max |
| `yuri.switch` | Android 系统 `Switch`，用户选择交给 TSX 的 `checked` owner |
| `yuri.vivo.fusion` | 支持的 vivo 手机上，顶栏与全局搜索用 `View.setLiquidFusionEnabled` 和 `setLiquidFusionParams` 渲染最多三个形状。Android `ValueAnimator` 驱动开合，保留原控件处理输入。减少动态效果、接口缺失或调用失败时各控件独立请求材质。 |
| `yuri.newSession.inputAX` | 结构化定位唯一输入框并写 `contentDescription`；歧义时报 `failure` 事件 |
| `yuri.input.metadata` | 校验同形快照，Android 无 AX identifier → 报 `unsupported` |
| `yuri.composer.spellcheck` | 移植 lease/coordinator 生命周期；Android 无 per-editor spellcheck → `unsupported`，绝不写 |
| `yuri.chat.headerCollapse` | Android 无平台导航栏可变换 → `unsupported` |
| `yuri.sheet.presentation` | Android 使用 NSH 自带 Sheet fallback；组件仅校验 props |
| `yuri.gui.previewContent` | 将已挂载的 GUI WebView 放入标准 `NativeSheet`，只消费当前原生呈现票据 |

`MainActivity` 装配全部 Bridge（含其他文件的 `RuntimeBridge`、`Resource*`、
`GuiPlugin*`、`Terminal*`、`RemoteDesktop*`、`VoiceRecognition*`、`SpeechPlayback*`、
`Passkey*`、`Notification*`、`AuthorizationCacheCleanup*`），
`RuntimeBridge.setOnInvalidate` 把失效原因交给 `NativeHandlers`。`onResume/onPause` 转
`setForeground`，仅退役外观请求的 revision，已绘制的主题继续显示。`TerminalBridge` 自己创建并注册
`NativeTerminalPreview`（不另建）。听写前先停止朗读
（`VoiceRecognitionBridge.setBeforeCapture(speech::invalidate)`），退出时
`SpeechPlaybackBridge.release()`。
Host 换代仅停止失效的语音录音，退后台停止当前录音。语音桥持续服务同一 Activity，只有 Activity 销毁才注销音频路由监听并关闭工作线程池。远程桌面与终端桥遵循同一生命周期：`invalidate()` 仅结束当前会话并允许重新建立，`shutdown()` 才在 Activity 销毁时标记不可用、注销网络监听并关闭线程池；`RelayTunnel` 为 `/api/remote-desktop/ws` 提供有界 32 条 / 1 MiB 队列，以承接真实 Host 在 `fallback` 抵达前的 `ready`/`offer`/ICE 突发消息。

`onRequestPermissionsResult` 合并转发给 `VoiceRecognitionPermissions.dispatch`
与 `NotificationBridge`；`onNewIntent` 的通知回执转交 `NotificationBridge.receiveTap`。

资源预览注册 `yuri.resource.html` / `yuri.resource.presentation` /
`yuri.resource.svgImage`，并转发 `ResourceBridge.SaveRequest`、`ResourceBridge.ShareRequest` 与
`GuiPluginDeviceBridge.DocumentTarget` 的活动结果。资源预览中的图片和视频在 Android 10 及以上直接通过 `MediaStore`（`Pictures/Yuri` / `Movies/Yuri`，`IS_PENDING` 原子提交）保存到系统相册，音频、SVG、文档及 Android 9 继续使用系统文件选择器。GUI 插件原生支持 HTML 保存、A4／Letter 分页 PDF 和 2 倍分辨率的 PNG 长图。HTML 与 PDF 通过系统文件选择器保存。PNG 在 Android 10 及以上保存到相册，Android 9 使用系统文件选择器。PDF 和 PNG 仅渲染插件提交的静态 HTML 快照，保留原生进度、取消与临时文件清理。GUI 浏览器 bundle 由构建脚本
staging 到 APK `assets/gui-plugin-preview`，首次使用复制到 `files/gui-plugin-preview`。
Apps 目录关闭后，原生桥在页面挂载成功时请求 `NativeSheet` 呈现 WebView。
匹配插件的文件预览共用该入口，库存和目录探测仍离屏执行。
标准 Sheet 完成关闭后回传当前呈现票据，原生桥据此释放 WebView 和租约并结算调用。
远程文件的 GUI 预览使用目标 Host 的插件清单、bundle 和文件读取，RPC 经同一目标的授权通道转发。

### 远程 localhost 预览

远程会话和资源页面打开 HTTP localhost 链接时，由现有 `resources.web.present` 资源 owner 创建一次性回环监听和 WebView。会话链接与资源页使用相同的长驻呈现调用，时限由原生租约持有。浏览器可访问同 origin 的 GET、HEAD、定长 POST 及 WebSocket，支持相对路径、根相对路径、同源重定向和 WS 子协议。上游固定为目标 Host 上选中的一个回环地址与端口。`RuntimeBridge` 重新核对 Hub、目标 instance 和 scope 后，直连使用原生 Bearer 和 Hub Origin。E2EE Relay 使用独立 carrier 与在该通道签发的 URL auth token。二者经已有目标 GUI-network v1 通道，目标授权和 scope 退休沿用服务端校验。

每次预览使用随机 `.localhost` origin 和原生设置的 HttpOnly 会话 cookie。监听校验精确 Host、Origin 和 cookie。预览 cookie、Yuri 凭据和浏览器转发头均不递交给目标应用。页面受限于该 origin，DOM storage、第三方 cookie、worker 和 HTTP 缓存关闭，IndexedDB 按每次预览的 origin 隔离。关闭、切 Host、退后台或五分钟到期时终止监听、通道和 WebView，并请求清除该 origin 的 cookie 与 Web Storage。WebView 的磁盘回收由平台负责。

普通文件和 HTTPS localhost 沿用既有资源预览路径。这个动态入口覆盖单个 HTTP origin。GUI 插件与非回环 HTML 预览通过离线固定 SHA-256 的 `libs/androidx-webkit-1.12.1-classes.jar`（`ProxyController`）与 `GuiNetworkGateway` / `GuiNetworkLeases` 装配回环 SOCKS5 代理，经本地或远程目标的 `/api/gui-network/ws`（直连或独立 E2EE Relay）访问 Host 视角网络（含 `http://` iframe、内网与 localhost 及 WebSocket）；最后一份租约释放、切 Host 或退后台时关闭监听并清除代理覆盖，不支持 `PROXY_OVERRIDE` 时回退直连 HTTPS。

Passkey 的 RP 校验读取 manifest meta-data
`com.yee94.yuri.nsh.associatedDomains`（逗号分隔 `webcredentials:<host>`）。
构建时设置 `YURI_WEBCREDENTIALS_DOMAINS="example.com,login.example.com"` 注入；
未设置则不写该 meta-data，passkey 明确返回 `passkey_associated_domain_required`。

## 明确 unsupported / 受限项

附件 bridge 的 runtime invalidation 仅取消当前选择，保留可重试回执和线程；真正销毁 Activity 时由 `shutdown()` 关闭线程。`NativeHandlers` 即便已经收到过失效通知，也必须逐次取消附件旧操作。选择器启动时取得 presentation hold，NSH 合并 Activity 状态和窗口焦点后再应用该标记。选择结果与启动失败释放 hold，结果先于窗口回焦时由 `MainActivity` 保留 NSH 前台状态直到回焦或下一次暂停。取消后的操作不能上传；上传仍校验原始 Host scope。`android-attachment-lifecycle.test.ts` 联编实际 `AttachmentBridge`，用 Android/NSH 测试替身验证重复失效后的重开、取消不上传、过期结果拒绝与文件单次上传；这不等于真机系统选择器或真实 Host 上传验收。

会话顶栏使用页面内覆盖层，系统返回继续由 NSH 导航栈处理。上下文与菜单使用渲染树 Popover，自带触摸遮罩。输入框对齐移动 WebView 的纯色背景，浮动 Tab、项目卡片、顶栏按钮、独立搜索框、Toast、展开的 Select、输入候选和选择器半浮层使用当前主题纯色，不使用背景模糊。

模型、Agent 和新会话选择器的 72%／98% 档位由 NSH Sheet 原生手势驱动。拖动只平移面板，面板样式不使用 `borderCurve: 'continuous'` 和模糊 `boxShadow` 以避免多遍离屏圆角裁剪与阴影重绘。固定操作区用 `ModelPickerFooter` 放进 Sheet 的 `footer`，由原生动画贴住可见底部。低档底部遮挡由 Android SDK `ScrollBox` 原生 `sheetPadding`（利用 `clipToPadding(false)` 仅扩展滚动范围而不裁短内容视口，落位防抖或触碰滚动时同步，`model-picker-presentation.tsx` `clippedBottom()` 恒返回 `0`）处理，开屏、拖动与弹簧动画期间零重排且全程无底部空白带，98% 档滚到底无额外空白；`ModalHost` 弹出时收起宿主键盘且 `NshView` 在 Modal 显示期间仅上报 Modal 自身键盘高度，避免宿主软键盘异步退出残留 IME 把 72% 面板误抬至 98% 再回弹。`detent` 和 `onDetentChange` 需作为独立属性传入，展开函数调用结果只读取一次，面板会弹回初始档位。模型收藏图标在 SVG 内应用透明度，避免滚动时逐行创建离屏图层。

左滑打开的会话切换器直接用原生动画插值绘制半透明遮罩，避免在拖动和滚动时为遮罩分配全屏离屏图层。共用任务行的项目标记底色、描边和分隔线也直接采用带透明度的主题色。

资源读取与 Web／GUI 预览的线程池随 Activity 释放。Host 授权换代、进入后台及恢复只撤销原读取和呈现，新的有效租约可继续读取。系统文件保存选择器在返回结果前保留当前租约。

| 能力 | 原因 |
| --- | --- |
| 下载/内置 Web 字体应用 | Android `Typeface.createFromFile` 的实例无法被 NSH 的 family-name token 解析，WOFF2 也不是 Typeface 格式；显式 UI/代码字体选择中非 `system-ui`/`monospace` 的请求仍投影为 `fontStatus: "unsupported"` 并列入 `unsupportedFonts`；主题继承字体按下述角色回退 |
| `yuri.input.metadata`、`yuri.composer.spellcheck`、`yuri.chat.headerCollapse` | 见上表；组件发 `unsupported` 事件，不伪造成功 |
| APNs 推送注册 | 无 FCM/GMS 依赖；由纯 Java 前台服务 `YuriNotificationService` 订阅 `GET /api/notifications/native-stream`（直连 `/health` `serverId` 校验 + E2EE `RelayTunnel` 自动回退）提供后台通知，使用 `res/drawable/ic_stat_notify.xml` 图标，点击走 `notification.external.peek`/`take`/`available` 授权绑定路由；`NotificationBridge` 同时保留本地 admission/receipt |

TSX 通过 `setColorScheme` 更新应用界面。状态栏使用同一外观模式调整图标，在跟随系统模式下响应 `uiMode` 变化。框架控件继续使用系统主题。

主题继承的已知 renderer 字体按固定 catalog 的 sans/mono 角色使用实际应用的系统字体；例如系统 UI/代码字体配合 JetBrains 主题时，正文使用系统 monospace，不因主题默认值弹出启动字体警告。用户显式选择无法应用的 UI/代码字体、未知 renderer family 仍返回真实 `unsupported`；未把系统回退冒充为已加载原始字体。`android-font-defaults.test.ts` 将实际 Host 外观投影交给生产 Java owner，覆盖启动、重试、Host 更换、主题 sans/mono 与显式不支持选择。

这条启动误报修正已在连接的 Android 真机上覆盖安装并冷启动复验：应用 UI hierarchy 可读且未检测到字体警告文案。该检查只覆盖此次启动提示，不代表自定义字体字形、下载或注册能力已经支持。

## 测试

纯逻辑（校验、receipt 阶段 CAS、journal、JSON、spellcheck lease、AX binding）
不需要 Android 运行时，直接在本机 JDK 运行：

```sh
cd packages/nsh/android
# receipt journal / upload policy / JSON
rm -rf /tmp/nsh-attachment && mkdir -p /tmp/nsh-attachment
javac --release 17 -d /tmp/nsh-attachment \
  src/com/yee94/yuri/nsh/NativeHandlersJson.java \
  src/com/yee94/yuri/nsh/AttachmentUploadPolicy.java \
  src/com/yee94/yuri/nsh/AttachmentReceiptJournal.java \
  tests/attachment-receipt/Main.java
java -cp /tmp/nsh-attachment Main

# composer spellcheck lease / input metadata binding
rm -rf /tmp/nsh-bindings && mkdir -p /tmp/nsh-bindings
javac --release 17 -d /tmp/nsh-bindings \
  src/com/yee94/yuri/nsh/NativeComposerSpellcheckLease.java \
  src/com/yee94/yuri/nsh/NativeInputMetadataBinding.java \
  tests/native-input-bindings/Main.java
java -cp /tmp/nsh-bindings Main

# notifications / passkeys (platform-free policy classes only)
rm -rf /tmp/nsh-policy && mkdir -p /tmp/nsh-policy
javac --release 17 -sourcepath src -d /tmp/nsh-policy tests/notification-policy/Main.java && java -cp /tmp/nsh-policy Main
javac --release 17 -sourcepath src -d /tmp/nsh-policy tests/passkey-policy/Main.java && java -cp /tmp/nsh-policy Main

# terminal / remote desktop / voice recognition（见各自 run.sh）
sh packages/nsh/android/tests/realtime-io/run.sh

# resources / GUI preview（编译期 NSH 存根 + android.jar；见 tests/resources-preview/README.md）
sh packages/nsh/android/tests/resources-preview/run.sh
```

| 测试 | 覆盖 |
| --- | --- |
| `tests/attachment-receipt` | assistant/uploadId 校验、percent-encoding、SHA-256、prepare→PUT→GET→ACK→DELETE、retiring fence、journal 64 上限/CAS/损坏存储 |
| `tests/native-input-bindings` | spellcheck 只在非 composition 时启用、retire 恢复、替换与 stale generation；AX binding 写入/让权/回滚/替换/单行拒绝 |
| `tests/notification-policy` | 通知 admission、receipt/TTL、CAS、retirement、后台 SSE 解析、指数退避、流配置/目标解析、external 点击收件箱与直连/中继故障分类 |
| `tests/passkey-policy` | passkey policy、会话隔离与单次尝试证明 |
| `tests/realtime-io` | 终端协议/渲染、远程桌面几何、语音识别的纯逻辑 |
| `tests/resources-preview` | 资源路由/MIME/上限、GUI 资产与响应白名单、导出策略 |
| `tests/resources-preview` | `Resource*`/`GuiPlugin*`/`YuriViewExport*` 媒体类型、scope 路由与 loopback/proxy admission、响应/MIME/大小校验、JSON、GUI header 白名单、有界 buffer/Relay 背压与尾段、contact attachment 描述符/generation/digest、preview 与 export 请求边界、设备策略（`sh tests/resources-preview/run.sh`，153 项） |

整包编译（`nsh.aar` 未生成时以 `android.jar` + 本地 `com.longbridge.nsh` API 存根验证）：

```sh
javac --release 17 -cp "$ANDROID_HOME/platforms/android-35/android.jar" -d /tmp/nsh-out $(find src -name '*.java')
```

`nsh.aar` 就绪后，把 `classes.jar` 加入 `-cp` 做最终联编；`android:build` 本身即执行该联编。

## 未在真机/模拟器验证

- `aapt2/d8/zipalign/apksigner` 全链路：本机尚无 `embed/android/nsh.aar`，构建脚本未端到端运行。
- `com.longbridge.nsh` 真实 API 签名：按 `~/Code/github/nsh/crates/nsh-platform-android/java`
  与文档写成，联编时仍需以 AAR 为准。
- 附件 PUT/DELETE 与 Host receipt 协议的真实网络行为；依赖 `RuntimeBridge` 实现 `AttachmentRuntime`。
- 字体、AX 标签、`CalendarView` 语言/周起始、启动页/图标在真实设备上的渲染。
- 相机扫码、语音、通知、终端、远程桌面、GUI 插件等其它 Agent 的能力。
