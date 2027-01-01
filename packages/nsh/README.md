# Yuri Native (NSH)

独立的 NSH 原生客户端，优先 iOS。参考 Noop 的 TSX + signals + 原生运行时组织方式，完整对齐当前 Yuri 手机端的项目、助理、计划、设置及其二级页面与弹层；优先级不缩减验收范围。

页面由 NSH 的 UIKit 后端渲染。没有 React、Capacitor 页面或承载主界面的 WebView。iOS 26 的系统 `TabBar` 使用 Liquid Glass，输入区域使用 `glassEffect: regular`；旧系统由 NSH 回退原生材质。应用标识为 `com.yee94.yuri.nsh`，与现有客户端并存。

## 工具链与构建

需要 macOS 和 Xcode 26+。NSH 锁定到 **v0.12.0 `7b4d3a7`**。使用该版本的 macOS arm64 CLI 和 iOS Dev embed 包，正式原生壳使用下文的补丁 SDK。CI 优先下载并校验固定哈希的官方 CLI 发布包（无对应发布包时自动回退源码编译）。TSX 单独编译可直接使用预编译 CLI。

```sh
# 默认先查找 .nsh/toolchain/nightly-7b4d3a7/bin/nsh，再查找 PATH；也可以显式指定。
export NSH_BIN="/path/to/nsh/bin/nsh"
# 自定义 distribution 布局时指定，否则从 NSH_BIN 推导。
export NSH_DIST="/path/to/nsh"

bun run --cwd packages/nsh nsh:check
bun run --cwd packages/nsh nsh:bundle
bun run --cwd packages/nsh ios:build
```

模拟器产物：`packages/nsh/.nsh/out/YuriNative.app`。

```sh
xcrun simctl install booted packages/nsh/.nsh/out/YuriNative.app
xcrun simctl launch booted com.yee94.yuri.nsh
```

## 热更新开发（iOS 模拟器）

```sh
bun run --cwd packages/nsh ios:dev                       # 构建热更新宿主、起 dev server、安装并启动
bun run --cwd packages/nsh ios:dev -- --device <名称|UDID> --port 8790
bun run --cwd packages/nsh ios:dev -- --no-build         # 宿主未变时跳过 Swift 构建
```

`ios:dev` 先用 `build-ios.mjs --dev` 构建 `.nsh/out/YuriNative-Dev.app`：链接 SDK 自带的 `NativeShellDev.xcframework`，以 `-D YURI_NSH_DEV` 编译，不打包 JS；宿主仍是完整的 Yuri Swift 宿主（Keychain、RuntimeBridge、Relay 等桥接都在）。随后 `nsh dev --server-only --release` 监听 `packages/nsh` 与它导入的 `packages/ui` 源码，保存 TSX/TS 后约 1s 重建并推送到模拟器里的 App，不需要重装。App 通过启动环境变量 `YURI_NSH_DEV_SERVER`（`ws://127.0.0.1:<port>/ws`）连接 dev server；没有该变量时仍回退到内置 bundle，生产构建不含这段代码。

- 修改 `ios/*.swift` 或 `nsh.json` 能力清单后需要重新 `ios:dev`（不带 `--no-build`）；纯 TSX/TS 改动无需重建宿主。
- 开发版与生产版使用同一个 bundle id（`com.yee94.yuri.nsh`），装在同一台模拟器上会互相覆盖；与其他人共用模拟器时请用 `--device` 指定独立的一台。
- 必须 `--release`：未压缩的依赖图会带上 `@pierre/diffs`，它在加载时调用 `Intl.PluralRules`，NSH 引擎不支持。生产构建靠 `stage-native-application.mjs` 剪掉同一批模块。
- 热更新会重启 JS 状态（回到首屏），不保留当前页面；原生桥与已保存的连接不受影响。
- 仅用于模拟器，不能与 `--device` 同用；`ios:build:dev` 只构建不启动。

设备架构构建使用 `ios:build:device`。未提供签名配置时产物为 unsigned。开发签名由 `NSH_SIGN_IDENTITY` 和 `NSH_PROVISIONING_PROFILE` 指定，构建脚本校验 application identifier、开发设备和到期时间。App Store 签名为主 App 和 Live Activity 扩展写入当前工具链的 Xcode、iOS SDK 元数据和 arm64 设备要求。构建脚本不自动发布或上传 TestFlight。

## iOS 通知与实时活动

- 模拟器构建内嵌 `YuriLiveActivity.appex`，可验锁屏和灵动岛。真机签名时，主 App `com.yee94.yuri.nsh` 的 profile 提供 `aps-environment`，扩展 `com.yee94.yuri.nsh.LiveActivity` 使用 `NSH_WIDGET_PROVISIONING_PROFILE` 指定的同团队 profile。App Store 构建要求两份 profile。开发构建缺少扩展 profile 时只安装主 App。
- Push Relay 通过 `YURI_PUSH_RELAY_APNS_APPS_JSON` 为 `com.yee94.yuri.nsh` 配置 APNs 权限。启用 Private Relay 后，Host 会自动复用已配对 Relay 的同源 `/v1/push/*`；若独立部署 Push Relay（如数据面走 Workers），可在 Host 设置 `YURI_PUSH_RELAY_URL` 覆盖。分发签名使用默认的 production 环境，开发签名对应 `YURI_PUSH_APNS_ENV=sandbox`。
- 更新 Host 和签名后的原生安装包后，连接 Host，首次由 App 发起系统通知授权。用同一台真机检查前台抑制、后台与冷启动点击，再验证任务进行中的锁屏／灵动岛、后台更新及结束。实时活动的原生改动随安装器发布。

## iOS Native Beta

完整发布使用同一版本和构建号签名并上传 Yuri Native iOS 到 TestFlight 内测，同时把签名 `YuriNative-<version>-android-arm64.apk` 放进 GitHub Release。稳定版验证内测关联后，由独立工作流将 Yuri Native 送 TestFlight 外测审核。桌面与移动发布完成后，同一流水线把 NSH 签名 `.nshpkg` 也附到该 Release，并验证 EdgeOne 的清单、包哈希和 Range 下载。预发布只推进 NSH beta 通道。

iOS 真机包和 Android APK 从 `bundle.nshc` 启动。入口 JS、Source Map 和剥离符号前的二进制单独保存在构建目录的 `symbols-ios` 和 `symbols-android`，CI 保留 30 天。按需加载的 JS 模块仍在安装包中。

需要补传同版本的 iOS 原生修复时，可在 `main` 手动运行 `Yuri NSH Native Beta`，提供原发布版本和新的 TestFlight 构建号。该入口使用当前提交构建 iOS，内置已配置的 NSH OTA 源和信任根，并验证内测分发。

全量发布公开后若仅 NSH OTA 失败，可在 `main` 手动运行 `Yuri NSH OTA`。填写原渠道、版本、构建号和 `release_tag`，例如 `v0.4.0-beta.2`。流程从该 tag 构建或复用签名包，将包附到原 Release，再更新并验证 EdgeOne 清单。

把 `nsh-native/vX.Y.Z-beta.N` 标签推到要发的提交，`Yuri NSH Native Beta` 会在 macOS runner 构建并签名主 App 和 Live Activity 扩展，上传 TestFlight，再回读确认内测组关联。标签可指向发布分支。`N` 是 Apple 构建号，须高于先前的 NSH 构建号。上传成功后，若只有分发失败，可在 Actions 重跑失败的 job。

使用 `NSH_IOS_DISTRIBUTION_CERTIFICATE_BASE64`、`NSH_IOS_DISTRIBUTION_CERTIFICATE_PASSWORD`、`NSH_IOS_APP_PROFILE_BASE64`、`NSH_IOS_LIVE_ACTIVITY_PROFILE_BASE64`，并复用仓库 App Store Connect API secrets。`NSH_TESTFLIGHT_INTERNAL_BETA_GROUP_ID` 和 `NSH_TESTFLIGHT_EXTERNAL_BETA_GROUP_ID` 分别指向 Yuri Native 的内测组与外测组。失败重试见[发布手册](../../docs/RELEASING.md#ios-testflight-分发)。流程沿用已保存的出口合规配置（含标准加密，本次分发范围不含法国）。加密实现或分发范围改变时，重新确认 Apple 出口合规，再调整 `NSH_IOS_NON_EXEMPT_ENCRYPTION` 和相关申报。

## Android

Android Host 与 iOS 共用同一份 TSX 与 `nsh.json`，由 `com.longbridge.nsh.NshView` 渲染，
无需 Gradle/Kotlin：

```sh
export NSH_BIN="/path/to/nsh/bin/nsh"
export NSH_DIST="/path/to/nsh"        # 含 embed/android/nsh.aar
export ANDROID_HOME="$HOME/Library/Android/sdk"

bun run --cwd packages/nsh android:build
```

Android SDK 构建和 APK 打包固定使用 `arm64-v8a`。本地只生成 `packages/nsh/.nsh/out/YuriNative.apk`。`android-evidence.json` 的 `variants` 记录 ABI 与文件名。发布构建需要 Android NDK 的 `llvm-strip`，本地可自动生成 debug keystore。SDK 要求
`platforms/android-35` 与 build-tools；minSdk 28、targetSdk 35。宿主调用、unsupported
清单、JVM 测试与未验证边界见 [`android/README.md`](./android/README.md)。

## Desktop (macOS & Windows)

macOS 和 Windows 正式包复用 Linux 的 `runtimeOnly` 依赖过滤，排除 Gateway 依赖中的 TypeScript 声明文件及其映射、JavaScript Source Map。运行时源码、原生模块、许可证和资源保留。开发包保留依赖中的调试文件。

桌面端复用同一份 `packages/nsh` 数据层、协议层与业务状态，由跨平台 Rust 宿主 `packages/nsh/desktop/`（macOS AppKit / Windows Win32，基于 NSH 0.12.0）承载，UI 布局与视觉规范对齐现有 Electron PC 客户端（三栏工作区 + 底部 PTY 终端 Dock + 居中设置弹窗 + 命令面板 + 独占 Assistants/Schedules/Usage 视图）。

macOS 正式版和开发版分别在 `Contents/Resources` 和 `desktop/target/Resources` 放置两套图标。`scripts/macos-app-light.icns` 打包为默认的 `icon.icns`，`scripts/macos-app.icns` 打包为 `icon-dark.icns`，对应仓库 `assets/brand/yuri/yuri-b-icon-{light,dark}-1024.png`。访达和未启动时使用白底图标。运行时，`desktop-application.tsx` 将聚焦工作区的实际浅深色通过 `desktop.appIcon` 同步到 Dock。切回浅色时，正式版恢复 `Info.plist` 声明的默认图标，开发版直接加载白底资源。

Windows 构建使用 Windows SDK 的 `rc.exe`（可通过 `RC` 指定路径）将 `scripts/windows-installer.ico` 嵌入主程序，图标组编号为 `1`，供资源管理器、窗口和托盘读取。打包时同一文件复制到 `nsh/icon.ico`，供系统通知使用。

Windows 桌面宿主通过 `scripts/build-desktop.mjs` 构建。脚本从 Cargo 解析的 NSH 源码生成 `desktop/target/windows-input`，仅为本次构建覆盖 `nsh-platform-windows` 和 `nsh-base`，接入 RichEdit 行内引用装饰、窗口内弹层、GUI 插件专用 WebView2 代理、更新前的 Gateway 退出回调和终端粘贴。交互终端支持 `Ctrl+V`、`Ctrl+Shift+V`、`Shift+Insert` 和右键菜单中的粘贴，`Ctrl+C` 仍发送中断。直接运行原始 `cargo build` 缺少这些接口。升级 NSH 时如注入位置变化，构建会报出需要检查的源文件和位置。

Windows 上可在 `packages/nsh` 运行以下检查。

- `node scripts/build-desktop.mjs --test-input` 验证真实 RichEdit 绘制、逻辑文本、选区和装饰移除。
- `node scripts/build-desktop.mjs --test-popover` 通过 Direct2D 像素回读检查弹层内的背景模糊和弹层外的清晰边缘。

```sh
export NSH_BIN="/path/to/nsh/bin/nsh"
# 如需使用本地 NSH 源码替代 Git 拉取，可选设置 NSH_SOURCE_DIR：
# export NSH_SOURCE_DIR="/path/to/nsh"

# 热更新开发（启动 nsh dev server 并拉起本地桌面宿主）
bun run --cwd packages/nsh desktop:dev

# 构建打包桌面产物（macOS: .nsh/out/desktop/YuriNative.app；Windows: .nsh/out/desktop/YuriNative-win/）
bun run --cwd packages/nsh desktop:build

# 桌面端 headless 引擎集成测试
bunx --package vitest@4.1.11 vitest run --config packages/nsh/vitest.config.ts packages/nsh/desktop-app.test.ts

# 验证带 Bun 的完整桌面包。使用隔离目录联网安装 OpenCode 并验证重启复用。Windows 将路径换成 YuriNative-win 目录。
YURI_TEST_DESKTOP_RESOURCES="$PWD/packages/nsh/.nsh/out/desktop/YuriNative.app/Contents/Resources" \
  bunx vitest run --project @yuriai/nsh packages/nsh/desktop-host-update.test.mjs -t 'packaged desktop'
```

`desktop:dev` 可与已安装的正式版 `YuriNative.app` 双开并存：宿主使用独立的 `com.yee94.yuri.nsh.dev` 应用标识与「Yuri Dev」窗口标题，数据写入单独的 `com.yee94.yuri.nsh.dev` 目录（`YURI_NSH_DATA_DIR` 可改），其下 `yuri/` 作为本地服务的 `YURI_DATA_DIR`。dev 模式下 `assistants.sqlite`、`assistant-workspaces/` 与 `scheduled-tasks.sqlite` 与正式版严格隔离（不从旧版迁移助手与定时任务，且默认关闭定时任务调度与 IM 通道，可通过 `YURI_SCHEDULER_ENABLED=1` / `YURI_CHANNELS_ENABLED=1` / `YURI_WEIXIN_ENABLED=1` 按需开启）；OpenCode 仍通过共享服务（`opencode serve --service`）挂接同一套对话数据，退出或重启任一端都不会停止 OpenCode 服务。

验证边界：macOS ARM64 Rust 宿主构建、`YuriNative.app` 打包（含 `validateNativeApplicationBundle` 资源与路径中立性校验）及 headless NSH 引擎集成测试已在本地通过；Windows Win32 原生编译/开窗、真机多显示器/IME/实窗视觉像素对比需在对应目标平台完成。

## 深链

聊天正文和旁支对话中的 `yuri://session/<id>?directory=...` 只打开已有会话。桌面端在已打开的工作区中按主机去重，只有一台主机返回匹配的会话 ID 和目录时才跳转。远端项目和移动端只查询聊天所属的连接。查询失败或命中不唯一时保留原对话并提示检查连接和路径。聊天链接不能触发配对、创建会话或打开项目等操作。

NSH 的 iOS、Android、macOS 和 Windows 复用 Yuri 的 `yuri://` 路由。可打开会话、助理、新会话草稿、项目目录、会话列表、状态、设置、文件和变更。`view/instances`、`view/mcp` 和 `view/update` 打开对应的原生设置入口。链接可在冷启动与运行中接收，导航在 Host 就绪后执行。桌面端会话链接查询已打开工作区的 Host，并在唯一命中的 Host 窗口打开。带 `prompt` 的新会话链接只预填草稿，发送仍由用户操作。

历史 scheme 仅用于接收。配对链接沿用一次性 v2 授权，移动端通过系统确认，桌面端由用户在连接表单里提交。系统注册需要安装新版原生壳。Windows 首次启动新版后完成注册。

## 生产 OTA

「设置 → 关于」将客户端检查与 Feedback 放在同一行。桌面端连接内置本机服务时，只提供客户端更新入口。远程连接和移动端可在 Yuri Server 版本旁检查服务端更新。桌面端手动检查发现新版本后，直接打开与侧栏下载入口共用的更新弹窗。Beta 偏好保存在设备上，并为可独立检查的客户端与 Host 选择更新渠道。客户端下载签名包后，退出并重新打开 App 即可应用。启动失败时，NSH 从最近健康包或内置包继续启动。没有配置更新源的开发构建在点按客户端检查时显示原因，仍可切换 Host 的检查渠道。客户端更新半浮层从目标版本标签的 CHANGELOG 读取当前版本之后、截至目标版本的更新内容。仅发布 OTA 时也可读取对应的 `nsh-beta/` 或 `nsh-stable/` 标签。读取期间或读取失败时，弹窗显示签名清单提供的摘要。Host 不支持自动更新时，Host 半浮层仍会显示可用版本和更新内容，供用户通过安装方式或服务管理器手动更新。

已授权连接的 NSH 桌面可从移动端「关于 → 更新当前实例」更新。目标桌面使用自身配置的签名更新源，优先提供可安装的完整桌面版本，也支持只有 OTA 的发布。确认后由目标桌面下载、验证并重启，移动端重连后读取此次任务的结果。完整安装包更新桌面和内置服务，OTA 更新桌面客户端。

1. 用 `node packages/nsh/scripts/build-ota-sdk.mjs ios` 和 `node packages/nsh/scripts/build-ota-sdk.mjs android` 从同一个锁定的 NSH 发布提交构建 SDK，分别将输出目录设为对应构建的 `NSH_DIST`。`NSH_BIN` 指向该提交的 CLI，签名包的最低运行时版本取自 `nsh-toolchain.mjs` 的 `nshVersion`，原生壳兼容性由 OTA 代际检查。SDK 构建需要 Rust 和目标平台工具链。Android 构建目标为 `arm64-v8a`。
2. 配置 `YURI_NSH_OTA_BASE=https://<EdgeOne>/nsh-ota/<壳代际>`、`YURI_NSH_OTA_MANIFEST_KEY`、`YURI_NSH_OTA_PACKAGE_ROOT`、`YURI_NSH_RELEASE_VERSION`、`YURI_NSH_RELEASE_BUILD`，走原有 iOS／Android 构建入口。商店分发若只提供原生更新，构建时设置 `YURI_NSH_OTA_FEED_ONLY=1`，客户端仍可检查签名清单并打开安装入口。iOS 分发签名使用 `NSH_IOS_SIGNING_MODE=app-store`、`NSH_SIGN_IDENTITY` 和正式 profile。Android 直装分发使用 `NSH_ANDROID_KEYSTORE`、`NSH_ANDROID_KEY_ALIAS`、`NSH_ANDROID_STORE_PASSWORD` 和 `NSH_ANDROID_KEY_PASSWORD`。
3. 用 `nsh keygen` 分别建立清单签名密钥、离线包根密钥和发布密钥。用 `nsh certify` 将发布密钥授权给 `com.yee94.yuri.nsh`。GitHub Actions `Yuri NSH OTA` 使用 `YURI_NSH_OTA_MANIFEST_SECRET`、`YURI_NSH_OTA_RELEASE_SECRET` 和 `YURI_NSH_OTA_RELEASE_CERT` Secrets，根私钥保留离线。仓库变量 `YURI_NSH_OTA_EPOCH` 对应壳代际，`YURI_NSH_OTA_SHELL_FINGERPRINT` 记录构建该代际安装包时运行 `node packages/nsh/scripts/ota-shell-fingerprint.mjs` 得到的值。安装目标由 `YURI_NSH_IOS_INSTALL_URL`、`YURI_NSH_ANDROID_INSTALL_URL` 提供。
4. 上线时先发布两个渠道的初始签名清单。原生桥、能力声明和 SDK 变更需要提高壳代际并先发布安装器。完整发布会同步更新同渠道所有已发布旧壳清单，让旧壳直接跳到最新安装器。纯 TSX／包内资源走 OTA。构建号跨渠道严格递增。若要把已经成功启动的新包回退到较早内容，以更高构建号重新签发较早内容并发布到目标渠道。Beta 切回 stable 时，只有 stable 提供更高构建号的稳定包，客户端才会提示应用该包。

Beta 先升级壳时，用 `YURI_NSH_OTA_BETA_EPOCH` 和 `YURI_NSH_OTA_BETA_SHELL_FINGERPRINT` 配置新代际。新壳读取带签名包的清单，旧壳读取只带安装链接的清单。稳定版继续读取通用代际配置。

完整发布的 Android 清单同时写入 `platforms.android`（GitHub Release 页面链接，兼容旧壳）与 `platforms['android-aarch64']`（`YuriNative-<version>-android-arm64.apk` 的直链、大小与 SHA-256 摘要）。具备 `REQUEST_INSTALL_PACKAGES` 权限与只读 `com.longbridge.nsh.UpdateApkProvider` 的 Android 新壳跨代际升级时，可直接通过 `nsh/updater` 在应用内断点续传下载、校验摘要与包名并拉起系统包安装器覆盖安装（未授权时引导开启「安装未知应用」并保留已下载 APK 供重试）；旧壳自动回退至外部浏览器打开 Release 页面。`YuriNative-<version>-android-arm64.apk` 仅支持 ARM64 设备。

完整发布桌面端时，CI 同时调用 `packages/nsh/scripts/build-desktop-deltas.mjs`（基于 `nsh update-manifest --previous`）为 macOS ARM64 与 Windows x64 生成从上一完整版本到当前版本的二进制增量补丁（`*.patch`），上传至对应 Release 并在 `platforms['macos-aarch64'].deltas` / `platforms['windows-x86_64'].deltas` 中声明；桌面客户端升级整包时优先拉取增量补丁，校验失败或基线不符时自动无缝回退整包下载。

兼容现有双端壳的改动可通过 `nsh-beta/vX.Y.Z-beta.N`（Beta）或 `nsh-stable/vX.Y.Z`（稳定版）**只发 NSH OTA**（跳过全部 Rust/原生安装包编译，同时签发移动端 `yuri-nsh-<channel>-<build>.nshpkg` 与桌面端 `yuri-nsh-desktop-<channel>-<build>.nshpkg`）。桌面端（macOS/Windows）在打包时注入 `assets/nsh-updater.json`（`/nsh-ota/desktop/<epoch>/{stable,beta}/latest.json`），冷启动走 `nsh_engine::updates::launch` 验签试运行与自动回退，下载后通过 `restartToPackage()` 重启生效；移动端继续走 `/nsh-ota/<epoch>/` 与 `runtime.reload`。标签和版本准备见[发布手册](../../docs/RELEASING.md#仅-nsh-ota)。

发布产物是 GitHub prerelease 下的签名 `.nshpkg`（Format 2 zstd 压缩）及同代际最近历史版本到当前版本的增量补丁 `.nshpatch`（`nsh update-manifest --previous-package` 自动生成并在 `latest.json` 的 `package.deltas` 声明）。EdgeOne 校验大小和 SHA-256 后同步提供 `.nshpkg` 与 `.nshpatch` 的静态下载及 Range 续传；已运行前序 OTA 包的客户端优先下载几十 KB 级 `.nshpatch` 本地重建并验签，任何异常自动回退整包下载。发布共享现有 `mobile-ota-production` 串行锁。

SDK 产物根目录的 `yuri-ota-sdk-{ios,android}` 记录 NSH 版本和对应平台的补丁配方哈希（`node packages/nsh/scripts/build-ota-sdk.mjs --source-hash ios` 或 `--source-hash android`）。`android:build` 和非 Dev 的 `ios:build` 无论是否配置 OTA，都会核对该标记，遇到官方原版或补丁过期的 SDK 时直接报错，以免原生补丁（如半浮层手势交接）被旧 SDK 悄悄丢掉；配方变化后需重新构建对应平台的 SDK。GitHub Actions `Yuri NSH SDK recipe` 在配方或构建脚本变化时分别运行 `--verify-source ios` 和 `--verify-source android`，把两套补丁应用到固定校验值的上游源码上，并跑标记测试，但不编译 Rust 或 Java。

SDK 构建在 `.nsh/ota-sdk-cache/{ios,android}` 下各维护一份源码和 Cargo `target`。同一平台每次只运行一个构建，Android 的各 ABI 由 Cargo 分目录复用。源码版本、归档校验值或补丁变化时重建该平台缓存。每次构建清除临时打包文件，成功导出的 SDK 路径仍可用作 `NSH_DIST`。如果进程被强制终止并遗留 `build.lock`，确认该平台的构建进程全部退出后可用 `rmdir` 移除空锁目录。

发布 CI 按 NSH 完整提交、宿主系统和架构复用 CLI。macOS ARM64 上的桌面、iOS、Android 和 OTA 任务共用一份 CLI，Windows x64 单独使用 `nsh.exe`。完整发布在创建 Release 时检查共享产物，缺失或临近过期时才调度 macOS 前置任务。`Warm NSH release toolchain cache` 在 `main` 和 `feat/nsh-desktop` 工具链或补丁变化时预热，也可手动运行。Windows 独立准备，iOS 和 Android 在 macOS CLI 就绪后并行准备。

未签名的 iOS XCFramework、Android AAR 按平台、架构和源码配方复用。配方包含 NSH 版本、提交、源码归档摘要和补丁。构建机镜像更新不影响成品键，改动不兼容的编译选项或目标架构集合时须升级对应缓存键版本。先查 Actions 缓存，再按完整键从本仓库可信预热或发布流程恢复，核对来源、SHA-256、CLI 版本、SDK 标记和目标架构。跨标签产物申请保留 90 天，在到期前 14 天内使用时重新上传。旧键产物可按相同提交或配方迁移。没有可用产物时从源码构建。每个版本独立打包和签名，只有 iOS 构建上传任务排队。

验证过的链路包括 iOS Simulator 和 Android Emulator 的本地签名 Beta 清单、下载、冷启动转正及启动失败回退。测试使用隔离设备和临时密钥。生产域名、商店签名和实际分发需要在首次启用时验证。

`Warm native release builds` 预热桌面 Rust 宿主、桌面所用的 Gateway Native 和 Windows Bun 下载缓存。发布时优先恢复未签名的桌面程序。依赖归档排除 Yuri 主程序和自身的编译记录。CI 通过 `YURI_DESKTOP_PREBUILT_HOST` 将本次验证或编译的程序交给正式包构建，客户端代码、Gateway JS、版本、OTA 配置和签名每次重新生成。本地 `desktop:build` 默认仍从源码构建。

NSH OTA 发布按目标端、Bun 和 Node 版本、锁文件、补丁、工作区依赖及打包脚本复用依赖。首次构建从两端的打包清单中提取依赖和 TypeScript，归档不包含业务源码、签名文件或 OTA 包。后续标签下载时校验来源和 SHA-256，用当前提交重新生成源码目录。缺少依赖时清理本次恢复的目录并重新安装。重跑、历史提交恢复和仅更新安装入口的任务沿用完整安装流程。

`Warm native release builds` 会预热双端 OTA 依赖。手动运行时勾选 `verify`，即可在干净的 macOS runner 上恢复依赖并输出两端源码目录的摘要，供对比首次安装的结果。

移动端与桌面端在独立目录并行打包。所有目标成功后才发布，任一失败都会等待另一端退出再清理签名文件。EdgeOne 部署后同时验收当前两端清单、签名、包摘要及 Range 下载，随后每批最多校验 6 个历史入口。

## 验证

```sh
# 从仓库根运行；NSH_BIN 用于原生引擎交互测试。
bunx --package vitest@4.1.11 vitest run --config packages/nsh/vitest.config.ts
# macOS 原生网络桥接与 Relay 集成验证。
bun run --cwd packages/nsh test:native
# 已启动模拟器上的 UIKit 历史采用/阅读锚点回归（默认测试不启动模拟器）。
NSH_HISTORY_IOS=1 bunx vitest run --config packages/nsh/vitest.config.ts packages/nsh/history-layout.test.ts
```

会话流式性能回归也在 `history-layout.test.ts` 中。它以 800 条合成消息验证倒序 List 在末尾更新 40 次时的行监听，并验证滚到历史后继续接收更新、返回最新时读取正确内容。手动采样时可对 `history-stream-performance-fixture.tsx` 使用 `nsh test --release --target ios --fps -v`，通过测试步骤点击 `stream-bench-start` 并等待 `stream-bench-result` 的 `BENCH` 输出。

Vitest 负责协议、状态与 UI smoke 测试。UI smoke 通过 NSH CLI 驱动真实 headless 引擎，测试 Host 来自 `tests/host.js`，仅由测试的 `--web-host` 参数加载，不在发布配置中启用。它验证原生视图、输入与请求边界，不能代替 UIKit 模拟器、物理键盘、相机、Keychain 或真实 Host 联调。

代码边界、协议来源和验收范围见 [DOCUMENTATION.md](./DOCUMENTATION.md)。

Chat 当前按同一真实会话逐区还原，不能用协议测试或成功构建代替视觉、键盘和手势验收。最新证据与已知差异见 [CHAT-VALIDATION.md](./CHAT-VALIDATION.md)；最初的全量源码审计保留在 [PARITY.md](./PARITY.md)。

消息分组与 Activity 现直接消费 Web 的纯 turn projection，模型 header 的身份与目录格式化、连续 Skill 和 Thought 折叠规则也共用纯逻辑。`NSH_PARITY_IOS=1` 可运行生产组件的 UIKit 整理/分段/pending-header 专项；这仍不等于动画及真实会话逐帧验收完成。

输入框引用通过独立原生装饰桥绘制，消息引用复用 Web detector；图片附件和 Markdown 图片共用全屏预览及原生缩放/平移。UIKit 输入图标证据见 [inline chips carrier](./tests/composer-inline-chips-uikit/README.md)，图片手势、来源动画和设备未验范围见 [预览验证](./NATIVE-IMAGE-PREVIEW-VALIDATION.md)。
