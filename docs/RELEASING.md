# 发布运行手册

npm scope 使用用户已申请的 `@yuriai`，公开发布包为 `@yuriai/web`、`@yuriai/relay-native`（Rust 原生 Relay，推荐）与 `@yuriai/relay-server`（旧 Node.js Relay）。仓库 `NPM_TOKEN` 需要该 scope 的发布权限；scope 名称确认不代表 token 权限或签名配置已验证。

执行任何发布前先验证仓库、scope、应用身份、签名、更新源所有权及真实原生安装产物；验证完成后才可设置 `YURI_RELEASE_IDENTITIES_VERIFIED=true`。当前候选仓库、scope、应用签名和线上域名尚未验证，发布工作流以 `YURI_RELEASE_IDENTITIES_VERIFIED` 阻塞。首次 Yuri 发布必须使用完整原生安装器；配置 `YURI_OTA_BASE_URL`、`YURI_OTA_DETECTABILITY_BASES` 及部署侧 `YURI_OTA_UPSTREAM_ORIGIN` 后才可启用 OTA。下文示例域名不是现有线上服务。

本手册覆盖 Yuri 的 GitHub Release。完整发布由 `.github/workflows/release.yml` 创建，包含 YuriAI 与 Yuri Native 的移动安装包。稳定版的 Yuri Native 通过独立流程送 TestFlight 外测审核。

用户说「发 beta / 更新 beta / 推新版本」时，**默认打 `v*`**，保证 macOS / Windows / Linux / APK 等安装包都在。不要因为 `mobile-release-plan` 是 `ota` 就改打 `mobile-beta/v*`——那条流水线只有 web bundle，没有桌面和 APK。

## 先选产物

1. 看工作区与最近 tag：改动落在哪些包，用户要更新的是手机、桌面，还是两边。
2. 在仓库根目录跑：

   ```bash
   node scripts/mobile-release-plan.mjs --json
   ```

   这份计划决定共享 OTA 是否需要提高原生壳最低版本。
   新仓库没有历史 `v*` 版本（或只有指向当前提交的首版标签）时，计划返回 `mode: native`、`reason: first_release`、`baseTag: null`，执行完整原生发布；显式指定不存在的 `--base` 仍会报错。
   自动比较基准只从当前提交可达、且与根 `package.json` 同主版本的 `v*` 标签选择，排除指向当前提交的标签。旧品牌或其他主版本线的更高版本号不能抬高本版本线的原生壳下限。
3. 按结果选 tag：

| 情况 | 产物 | Tag | 触发 |
|---|---|---|---|
| 默认新版本，纯 web 变更（`mode: "ota"`） | 桌面 macOS/Win/Linux + Android APK/AAB + npm + 同版本 OTA + 两个 App 的 TestFlight 内测 | `vX.Y.Z-beta.N` | `release.yml` |
| 新版本含原生壳变更（`mode: "native"`） | 上行全部，且提高 `minShellReleaseVersion`，引导不兼容的旧壳重装 | `vX.Y.Z-beta.N` | `release.yml` |
| 用户明确只要已装手机 App 的 web 热更、不要任何安装包 | 仅 web bundle OTA（无 iOS） | `mobile-beta/vX.Y.Z-beta.N` | `mobile-beta-ota.yml` |
| 用户只更新已安装的 NSH（PC + 移动端）且双端壳指纹兼容 | 仅已签名的 NSH 移动/桌面 `.nshpkg` 与清单（跳过全部原生/Rust 编译） | `nsh-beta/vX.Y.Z-beta.N` / `nsh-stable/vX.Y.Z` | `release.yml` → `nsh-beta-ota-only` / `nsh-stable-ota-only` |
| 稳定版 | 桌面 + Android APK/AAB + npm（`@yuriai/web` 与 `@yuriai/gateway-native-*`）+ 同版本 OTA + 两个 App 的 TestFlight 内测，Yuri Native 另送外测审核 | `vX.Y.Z` | `release.yml` |
| 仅 Rust 原生 Relay（独立发版，不随 `v*` 触发） | `@yuriai/relay-native`（5 端静态二进制 + 多架构 Distroless Docker + Workers WASM）。详情见 `packages/relay-native/DOCUMENTATION.md` § 4。 | `relay-native/vX.Y.Z` 或 `relay-native/vX.Y.Z-beta.N` | `relay-native-release.yml` + `relay-native-docker.yml` |
| 仅旧版 Node.js Relay（独立发版，不随 `v*` 触发） | `@yuriai/relay-server` + 多架构 Relay Docker 镜像 | `relay/vX.Y.Z` 或 `relay/vX.Y.Z-beta.N` | `relay-release.yml` + `relay-docker.yml` |
| 稳定通道同等判定 | 上表把 `beta` 换成 `stable`，默认新版本用无后缀 `vX.Y.Z`；仅热更用 `mobile-stable/vX.Y.Z` | 同上 | 同上 |

完整 `v*` 发布默认上传两个 iOS App，`skip_ios=true` 可显式跳过。仅 `mode: native` 将 `activeBundle.minShellReleaseVersion` 提高到本轮发布版本号。客户端根据此字段区分一键 OTA 和重装，build number 用于 TestFlight 和产物识别。

默认 `v*` 仍会产出桌面与 APK；同版本 web bundle 由 `mobile-native-targets` 写入 OTA 通道。`mobile-beta/v*` / `mobile-stable/v*` 才是「只有 OTA、没有安装包」。`relay/v*` 是独立命名空间，只发 Relay npm 与 Docker，不会走 `release.yml`。

桌面更新现与移动端共用频道 JSON 和决策接口。CI 从同一次 Web 构建打包两份资源：mobile 保留 Capgo 格式，desktop 包含桌面入口及 `desktop-backend` 后端源码和版本清单；两者位于同一 `activeBundle`，共享版本、灰度和频道。桌面下载后重启 Electron，同时加载新版 UI 和本地后端。新版后端 OTA 不自动回退，启动失败需重新安装。`scripts/desktop-ota-assets.mjs` 对桌面壳、锁定依赖、壳共享的 config-sync/路径工具/ZIP 模块和本地语音原生 worker 计算指纹；普通后端源码不再提高最低壳版本，指纹变化时仍必须发 `v*`，纯 OTA 标签会被拒绝。`activeBundle.desktop.minShellReleaseVersion` 仅在指纹变化时提高，并与实际安装的壳版本比较。新 CI 不发布 `latest*.yml`；首次启用后端 OTA 需要安装带后端加载器的新版壳。全量发布先完成 `finalize-release`，再发布共享 OTA，避免原生升级链接指向 Draft Release。

仅当用户明确只要 OTA、不要安装包时，才只打 OTA tag，且不要同时打 `v$VERSION`。OTA 版本必须**高于**当前通道 `activeBundle.releaseVersion`。`version:bump` 与 `CHANGELOG.md` 两路都要写。

资格细则与 OTA 步骤见下文 `Mobile OTA releases`。

### OTA 主版本隔离（X.Y.Z 的 X）

- OTA 按「主版本 × beta/stable」选包：1.x 只跟随 1.x，2.x 只跟随 2.x；Beta 切回正式版也不能跨主版本。
- 正式版 OTA 发布同时推进同主版本的 beta 通道到该正式版，保留 beta 通道身份、最近两个回滚包及其他主版本线；若 beta 已有更高版本，则保留该 beta，不降级。同步使用正式版的移动端/桌面包、壳门和原生安装目标，beta 用户无需关闭 beta 开关即可收到正式版。
- 首次发布第二条主版本线之前，先把支持该规则的 update-service 部署到 Vercel 与 EdgeOne。旧客户端继续通过 `currentBundleId` / `nativeVersion` 推导主版本；新客户端明确发送 `releaseMajor` 并拒绝跨主版本响应和下载。
- 渠道 JSON 保持 schemaVersion 1，根节点为本次发布线，`majorReleases` 保存其他主版本线。发布脚本按主版本继承壳门、原生目标、generation 和回滚包，全量快照保留两渠道所有主版本引用的 zip。禁止用旧版 assemble/rollout 脚本覆盖线上多主版本清单；1.x 维护分支也必须同步这些发布脚本及其 update-service 依赖模块。
- 灰度、暂停、回滚或修改原生目标时用 `rollout.mjs --major 1` / `--major 2`；工作流 `mobile-beta-rollout.yml` 的 `major` 输入同义。省略时沿用根节点对应的发布线。发布新版本时主版本直接从 `--version` 推导。
- 未发布的主版本返回无更新，不拿其他主版本兜底。跨主版本迁移需要安装对应主版本的原生包。
- detectability verifier 根据 `--version` 选择对应主版本线，并在 Vercel、EdgeOne 检查跨主版本隔离；`2.0.0` 边界处的旧版画像按隔离规则验证，不再要求 1.x 检测到 2.x。

## 发布前检查

### 更新源与客户端地址

发布仓库必须配置 `YURI_OTA_BASE_URL`（Vercel 权威 HTTPS origin）、`YURI_OTA_MIRROR_URL`（EdgeOne HTTPS origin）及 `YURI_OTA_DETECTABILITY_BASES`（两者以逗号分隔）。EdgeOne 的 **构建环境**必须可读 `YURI_OTA_UPSTREAM_ORIGIN`（Vercel origin），不能只配置给运行时函数；项目根目录为 `deploy/update-service`，使用其中的 `edgeone.json`。EdgeOne 构建取齐并校验完整线上快照后才发布，运行时检查、下载和续传不再依赖 Vercel。部署后必须验证两个入口公开可用及 EdgeOne 完整静态资源，不以代理返回 200 作为成功。

原生发布、独立 Mobile Release 和 OTA 构建均将这两个 origin 注入 Electron、Capgo 和移动 UI：桌面与原生下载走 EdgeOne，UI 同时保留 EdgeOne/Vercel 两条检测地址。`scripts/verify-release-update-env.mjs` 在打包前拒绝空地址、占位符、路径错配及主镜像混用。首次补齐或更换原生更新地址必须重新发布安装包，线上配置无法修复已烘焙空地址的旧原生壳。

EdgeOne 的一次性配置必须关联 **`yee94/yuri` 的 `main`**，根目录为 `deploy/update-service`，并为 `main` 创建部署钩子，将 URL 保存在仓库 Actions Secret `YURI_EDGEONE_DEPLOY_HOOK` 中。三个 OTA 发布入口在修改 Vercel 前检查该配置，随后同步清单并显式调用钩子；清单未变化也照常触发，不能把 push 成功当成 EdgeOne 已开始部署。钩子工作流启用后关闭 Git 生产自动部署，由 Actions 的生产锁统一调度，避免重复构建竞态；后续正常发版不需要登录控制台。钩子 URL 是凭据，不得写入仓库或日志。

不能继续绑定备份仓库；代理返回的最新 OTA 版本不能证明服务代码已更新。仓库内 `edgeone.json` 覆盖控制台构建/输出设置。仅更新服务代码也会由 `.github/workflows/update-service.yml` 在 `main` push 后先跑测试，再复用 `refresh-distribution` 原样刷新现有资源及两入口完整下载验证，不需要发新 App。该自动入口排除清单 bot 提交，避免递归触发；部署请求成功后仍必须通过静态清单、完整下载、Range 以及服务源码版本验收。

设定版本号：

```bash
VERSION=1.15.8
```

1. 用统一脚本更新各发布包版本：

   ```bash
   bun run version:bump -- "$VERSION"
   ```

2. 在 `CHANGELOG.md` 的 `[Unreleased]` 下方新增正式版本段落：

   ```md
   ## [1.15.8] - YYYY-MM-DD

   - 面向用户的改动说明。
   ```

   `release.yml` 会校验此段落；版本号、tag 和 changelog 标题应保持一致。

   CHANGELOG 只记录用户可感知的功能、修复和必要兼容性变化。不要添加「本次发布说明」或同类发布范围前言，也不要重复列出安装包平台、OTA 通道、是否上传 TestFlight、是否进入稳定更新等流水线信息；这些由发布流程及 Release 元信息表达。历史条目遵循同一规则。Beta 升为正式版时，将上一正式版以来的 Beta 改动汇总进正式版条目。

3. 执行发布前验证：

   ```bash
   bun run release:prepare
   ```

4. 检查提交内容，创建发布提交和 tag：

   ```bash
   git status
   git diff --check
   git add package.json packages/ui/package.json packages/web/package.json packages/electron/package.json packages/vscode/package.json CHANGELOG.md
   git commit -m "release: v$VERSION"
   git tag "v$VERSION"
   ```

## 触发发布

### 仅 NSH OTA（PC + 移动端统一纯 OTA）

使用 `nsh-beta/vX.Y.Z-beta.N`（Beta）或 `nsh-stable/vX.Y.Z`（稳定版），先在 `main` 跑 `bun run version:bump -- "$VERSION"` 并补齐 `CHANGELOG.md`，再推送该标签。此入口完全跳过 Rust 宿主、macOS/Windows 安装包、iOS/Android 原生构建和 npm，只调用 `Yuri NSH OTA`（`.github/workflows/nsh-ota.yml`）同时产出并签发**移动端 + PC 桌面端** `.nshpkg` 及 EdgeOne 清单（手动 dispatch 可通过 `targets` 选 `both` / `mobile` / `desktop`）。

纯 OTA 推进客户端版本。Host 检查更新时使用自身的发布渠道和安装产物，npm/Bun 版本随完整 `v*` 发布推进。修改桌面 Host 或 SSH 更新逻辑后，通过完整 `v*` 发布交付新版桌面壳。

- **双端壳指纹门禁**：移动端校验 `node packages/nsh/scripts/ota-shell-fingerprint.mjs`，桌面端校验 `node packages/nsh/scripts/ota-shell-fingerprint.mjs desktop`（覆盖 `packages/nsh/desktop`、`packages/gateway/src`、`packages/gateway-native`）。
- **原生壳/网关变更**：必须走完整 `v*` 发布，并在推送 `v*` 前升级对应 GitHub Actions 仓库变量：
  - 移动端：Beta 更新 `YURI_NSH_OTA_BETA_PREVIOUS_EPOCH`、`YURI_NSH_OTA_BETA_EPOCH`、`YURI_NSH_OTA_BETA_SHELL_FINGERPRINT`；稳定版更新无 `BETA_` 前缀的同名变量。
  - 桌面端：Beta 更新 `YURI_NSH_DESKTOP_OTA_BETA_EPOCH`、`YURI_NSH_DESKTOP_OTA_BETA_SHELL_FINGERPRINT`；稳定版更新 `YURI_NSH_DESKTOP_OTA_EPOCH`、`YURI_NSH_DESKTOP_OTA_SHELL_FINGERPRINT`。
- 完整 `v*` 发布为当前代际签发 `.nshpkg`。桌面端同时发布 macOS 与 Windows 原生更新归档，签名清单记录各归档的地址、大小和 SHA-256。同渠道旧代际也可通过应用内下载和重启完成原生升级。后续桌面纯 OTA 沿用上一份清单中的原生归档。移动端旧代际继续使用平台安装入口。已有发布的重试沿用原标签及构建号。

### 明确不发布 OTA

用户明确要求安装包发布但不更新 OTA 时，提交版本与 changelog 后推送当前发布分支，通过 `workflow_dispatch` 传入 `skip_ota=true`：

```bash
gh workflow run release.yml --repo yee94/yuri --ref <release-branch> \
  -f version="$VERSION" -f dry_run=false -f skip_ota=true
```

此路径保留桌面、Android、npm、Relay 与正常 Release 发布，跳过 `build-shared-ota` 和 `mobile-native-targets`。iOS 仍由原生变更计划决定。不要另行推送 `v*` tag，以免触发不带该输入的第二次发布；Release 的 tag 由 CI 按本次 `github.sha` 创建。默认 tag 发布仍包含同版本 OTA。对于 OpenCode 2 预览分支，使用该分支的实际 ref，不合并到稳定发布分支。

### OTA 源站不可用时自动跳过

EdgeOne（`YURI_OTA_MIRROR_URL`）是共享 OTA 的主发布与验证源，从 GitHub 取共享 OTA ZIP。`release.yml` 在 `mobile-native-targets` 之前运行 `ota-origin-check`，探测 EdgeOne 本通道的 `/ota/channels/<channel>.json`。非 2xx 时跳过共享 OTA，安装包、npm、Relay 和使用独立签名清单的 NSH OTA 照常发布；恢复后在原 run 中重跑 `Check OTA origin availability` job 及其下游任务，沿用原版本和 tag。可选的 Vercel 镜像发布与可检测性校验仅在 `YURI_OTA_WRITE_VERCEL == 'true'` 时以 `continue-on-error` 运行，不再阻塞 EdgeOne 共享 OTA。

### 明确不发布 TestFlight

用户明确要求跳过 iOS / TestFlight 时（例如稳定版只发桌面与 Android），同样通过 `workflow_dispatch` 传入 `skip_ios=true`：

```bash
gh workflow run release.yml --repo yee94/yuri --ref main \
  -f version="$VERSION" -f dry_run=false -f skip_ios=true
```

`skip_ios=true` 会让 `mobile-release` 不构建、不上传 iOS，也不发布外测组，其余桌面、Android、npm、Relay 与同版本 OTA 照常发布。不要另行推送 `v*` tag；同一版本只走这一次入口。

### 默认 tag 发布

tag 是正式发布的标准入口。精确推送当前 tag，避免把本地历史 tag 一并推送：

```bash
git push origin main
git push origin "v$VERSION"
```

`release.yml` 在 `v*` tag push 后创建 Draft Release、构建桌面端和 Android、上传产物，将 `@yuriai/web` 与 `@yuriai/relay-server` 发布到 npm，再将 Draft Release 发布为正式 Release。Android 流程会生成签名 APK/AAB 并上传到对应 GitHub Release。`build-shared-ota` 与安装包并行构建同版本的桌面及移动 OTA ZIP。Release 公开且 EdgeOne 探活通过后，`mobile-native-targets` 取回 ZIP，在生产发布锁内读取线上清单、上传 ZIP 并切换更新清单。两个 iOS App 的构建、签名和 IPA 上传仍是发布门禁，Yuri Native 的外测送审走独立 workflow。IPA 已上传时，可按下文独立重试分发。

npm 发布需要仓库 Secret `NPM_TOKEN`（对 `@yuriai` scope 有 publish 权限）。稳定版发到 `latest`；含 `-` 的 prerelease 使用 `--tag beta`，不会覆盖 `latest`。`dry_run=true` 会跳过 npm 发布。完整 `v*` 只发布 `@yuriai/gateway-native-*` 与 `@yuriai/web`；**Relay 不再跟随 `v*` 发布**，由独立的 `relay-native-release.yml`（`relay-native/v*`）和 `relay-release.yml`（`relay/v*`）管理，版本号通过 `bun run version:bump:relay -- "$VERSION"` 独立维护。

Linux 双架构 job 还通过 `packages/web/scripts/portable/Dockerfile` 在 Debian 12 上构建
`yuri-<version>-linux-{x64,arm64}.tar.gz`、同架构的 `-slim.tar.gz` 及各自的 `.sha256`。精简包复用已有 OpenCode，缺失时由 CLI 按配置自动安装。完整包内含独立 Node 24、
预编译模块、GCC 运行库、Web 资源和原生 OpenCode。导出前必须在没有系统
Node/npm/Python/编译器的 slim 容器中通过原生模块、PTY、启动/停止和 HTTP 验收。
要求 glibc 2.36+，暂不提供 musl 版；不能用 AppImage 替代无桌面 Linux CLI。

### 跨标签构建复用

`Warm native release builds` 在 `main` 和 `feat/nsh-desktop` 的桌面宿主、原生网关、锁文件或构建配方变化时预热，也可手动触发。已有且剩余有效期超过 5 天的记录只做来源检查。发布任务下载并验证 SHA-256，拒绝来自其他仓库、PR 或无关 workflow 的产物。新缓存保留 30 天，临期使用时重新上传。原有 NSH CLI 和移动 SDK 保持各自的版本键和 90 天保留策略。

- `release-build/identity.mjs` 将目标平台、编译器、SDK、编译选项、Cargo 配置、锁文件和源码纳入缓存键。桌面宿主命中后跳过 Cargo，源码变化时先查依赖归档，再尝试旧版桌面缓存。缺失或校验失败则正常构建。每次发布仍从当前提交组装、签名和验证安装包。
- Gateway Native 的五种 npm 目标分别复用原生二进制，每次重新生成当前版本的 npm 包。Windows 桌面与 npm 使用同一目标，由 npm 任务负责写入共享归档。Windows Bun 只复用隔离目录内的包下载缓存，始终执行依赖安装。
- Linux 任务仅在容器内安装依赖和编译 Gateway。每次运行重新发现 OpenCode 版本，打包并验证完整包和 Slim 包。Docker 层只在有相应本地缓存的构建器中复用。
- 变更编译或归档格式时同步检查 `.github/actions/release-build` 和 `.github/actions/nsh-release-toolchain/artifact.sh`。修改 `build-desktop.mjs` 后按上文检查桌面 OTA 壳指纹。

### Beta / prerelease

这是 Agent / 发布命令的强制规矩，不只是建议。带 semver 预发布后缀的版本（任意含 `-` 的版本，推荐 `X.Y.Z-beta.N`，如 `1.16.94-beta.2`）必须与稳定自动更新通道隔离。

**判定**

| 形式 | 类型 | 自动更新 |
|---|---|---|
| `1.16.95` | 稳定正式版 | 可以进入 `/releases/latest` 与 Vercel update feed |
| `1.16.95-beta.1` / `1.16.95-rc.1` | prerelease | **禁止**进入稳定自动更新 |

**发布时必须**

1. 使用 `X.Y.Z-beta.N`（或其它 semver prerelease）形式；禁止把 beta 内容打成无后缀的 `X.Y.Z`。
2. 依赖 `release.yml`：含 `-` 的版本创建/发布 GitHub Release 时设置 `prerelease: true`，从而**不会**成为 `/releases/latest`。
3. 依赖 finalize-release **跳过** `deploy/update-service/release-manifest.json` 写入；`write-release-manifest.mjs` 对 prerelease 直接 exit 0。Agent 不得手工把该 manifest 改成 beta 版本并推送。
4. 官网下载区只展示最新**正式版**：`site/assets/downloads.js` 的 `resolveRelease` 跳过 prerelease、draft 与 `mobile-*/v*` OTA tag，CI 的 `sync-downloads.mjs` 在没有正式版时失败而不回退到 beta，外部用户不会从官网下载到 beta。
5. Electron 与移动端共用 OTA 的 beta/stable 频道；稳定壳默认 stable，用户显式打开 beta 开关才订阅 beta，关闭后可确认回退同主版本 stable。
6. beta `v*` 将两个 iOS App 分发到各自的内测组。外测组和 Beta App Review 只接收 Yuri Native 稳定版。显式 OTA-only 标签只发布热更。

**发布时禁止**

- `gh release edit v…-beta… --latest`，或去掉 beta 的 prerelease 标记（除非用户明确要求把该版本升格为正式版）。
- 把 beta 版本写入 `release-manifest.json`，或手动上传/覆盖稳定通道上的 `latest.yml` / `latest-mac.yml` / `latest-linux*.yml` 指向 beta。
- 假设 “版本号里有 beta 字样就够了”——GitHub Latest 与 Vercel desktop feed 只认 **是否 prerelease**，不认名字。

**通道说明**

- 桌面改用移动端同一份 `ota/channels/{beta,stable}.json` 和 `/v1/mobile/update/check`（`platform: desktop`）。OTA 不兼容时，按决策中的精确安装包版本读取 GitHub Release 下的 `full.yml` / `full-mac.yml` / `full-linux.yml` / `full-linux-arm64.yml`，在应用内下载全量安装包并重启安装，不跳转 GitHub。清单由 `write-installer-feed.mjs` 对完整产物计算 SHA-512。新发布不上传 `latest*.yml`。已安装的 2.0.0 及更早客户端仍请求 `/desktop/latest*.yml`；更新服务把这些名字映射到 GitHub Latest 上的对应 `full*.yml`，并把相对安装包地址改写成 `releases/latest/download/`，这样它们能装上支持新协议的最新稳定壳。稳定客户端不会因此看到 prerelease。
- Android 最新 APK 同样读 `/releases/latest`。
- Web / VS Code / Capacitor 的 JSON 更新检查读 `release-manifest.json`（只应含最新稳定版）。
- 用户从 Release 页**手动下载** beta 安装包不受影响；被隔离的只有稳定客户端自动更新。

**误发恢复**

若 beta 已变成 Latest 或已污染 update feed：

```bash
gh release edit "v$BETA_VERSION" --prerelease --repo yee94/yuri
gh release edit "v$STABLE_VERSION" --latest --repo yee94/yuri
# 如 release-manifest.json 已被写成 beta，改回最新稳定版并推送 main
```

然后确认：

```bash
gh api repos/yee94/yuri/releases/latest --jq .tag_name   # 应为稳定版
curl -sS https://updates.example.com/ota/channels/stable.json
```

Agent 入口命令：`.opencode/commands/release.md`。

### Relay-only releases（`relay/v*`）

只发布 `@yuriai/relay-server` 与 Relay Docker 时，打独立 tag，不要打普通 `v*`。`relay/v*` **不会**创建 GitHub Release，也**不会**跑桌面、Android、iOS/TestFlight 或 OTA。

| Tag | npm dist-tag | Docker | 其它产物 |
|---|---|---|---|
| `relay/vX.Y.Z` | `latest` | `relay-docker.yml` 多平台镜像（`:version` + `:latest`） | 无 |
| `relay/vX.Y.Z-beta.N`（任意含 `-` 的 prerelease） | `beta` | 同上 | 无 |

版本从 tag 解析（去掉 `relay/v` 前缀），必须**严格等于** `packages/relay-server/package.json` 的 `version`。根目录 `package.json` 不必一致。普通 `v*` 路径仍要求根版本与 Relay 包版本一致。

```bash
VERSION=1.19.0-beta.38
# 先让 packages/relay-server/package.json 的 version 等于 $VERSION 并提交
git tag "relay/v$VERSION"
git push origin "relay/v$VERSION"
```

`relay-release.yml` 会校验 tag / 包版本、要求 `NPM_TOKEN`，并用 pinned Bun 1.3.14 / Node 24 做 frozen install 后跑 Relay 全量 Vitest、type-check、lint、Node smoke 与 `npm pack --dry-run` 包契约检查。npm 与 Docker 发布都依赖该测试 job 成功；`release-gate` 纳入测试结果。Docker 复用 `.github/workflows/relay-docker.yml`（`linux/amd64` + `linux/arm64`），并关闭根版本匹配。镜像默认入口仍是 Layer 1，同时携带 Node 24 与 `yuri-push-relay`。Secrets / variables 与完整 release 相同：`NPM_TOKEN`、`DOCKERHUB_TOKEN`、`DOCKERHUB_USERNAME`。普通 `v*` 行为不变。

手动验证（不发 npm、Docker 只构建不推送）：

```bash
gh workflow run relay-release.yml \
  --repo yee94/yuri \
  --ref main \
  -f version="$VERSION" \
  -f dry_run=true
```

查看运行：

```bash
gh run list --repo yee94/yuri --workflow relay-release.yml --limit 3
gh run watch <run-id> --repo yee94/yuri
```

仅镜像重发、不发 npm 时，直接运行 `Relay Native Docker` 或 `Relay Docker` workflow。

### iOS TestFlight 分发

`mobile-release.yml` 的 iOS 发布任务使用 GitHub 托管的 `xcode-27` 镜像，在安装签名材料前检查实际选中的 iPhoneOS SDK 至少为 27。Apple 的 ITMS-90725 通知指出，2027 年 4 月起上传 iOS 和 iPadOS 构建须使用 Xcode 27 和 iOS 27 SDK 或更新版本。此处的 SDK 版本是编译要求，设备最低系统版本仍由 Xcode 工程的 Deployment Target 定义。

在 GitHub 仓库的 **Settings → Secrets and variables → Actions → Variables** 设置：

- `TESTFLIGHT_INTERNAL_BETA_GROUP_ID` 指向 YuriAI 内测组。仅有一个内部组时可省略。
- `NSH_TESTFLIGHT_INTERNAL_BETA_GROUP_ID` 指向 Yuri Native 内测组。
- `NSH_TESTFLIGHT_EXTERNAL_BETA_GROUP_ID` 指向 Yuri Native 外测组。未配置时，按官网的 `YURI_NSH_IOS_INSTALL_URL` 匹配唯一启用了该公开链接的外测组。送审前验证群组属于 Yuri Native 且为外部组。
- `YURI_NSH_IOS_INSTALL_URL` 为官网构建、发布流程和 Native OTA 提供 Yuri Native 的公开邀请链接。未配置时使用当前公开邀请地址。

`mobile-release.yml` 在 YuriAI 上传 IPA 后写入内测请求。`nsh-native-beta.yml` 上传 Yuri Native 后验证内测关联，并为稳定版写入外测请求。`testflight-review.yml` 在源 workflow 完成后按 App 读取同仓库请求，校验 run 和 commit，匹配 Bundle ID、marketing version 与 build number。YuriAI 只关联内测组。Yuri Native 稳定版在外测组关联回读成功后提交 Beta App Review，Apple 批准后可供外测安装。

分发或送审失败时重跑对应的 job。也可手动运行 `testflight-review.yml`，选择 App 并填写已上传的版本和 build number。默认仅重试内测。重试 Yuri Native 稳定版的外测时，传入 `publish_external=true`：

```bash
gh workflow run testflight-review.yml --repo yee94/yuri --ref main \
  -f app=native -f version=0.1.0 -f build_number=5 -f publish_external=true
```

脚本同时匹配 marketing version 和 build number，已送审的构建不会重复送审，也不重新打包或上传 IPA。外测群组未开启公开链接时记录 `Public link: not enabled`；邮箱邀请群组不依赖公开链接，已成功送审不会因此报错。

外测滚动清理只在本次送审成功或确认已送审后执行，保留当前构建及上传时间最新的 3 个构建；其余构建只有在删除前读取到 `externalBuildState: WAITING_FOR_BETA_REVIEW`（等待审核）时才可移出外测组。已获批、正在外测、正在审核及未知状态一律保留，不因连续发版撤回任何已审核可用版本（直至 Apple 自然过期）。状态读取失败、上传时间缺失或群组列表不完整时不做对应删除；送审失败或被限流推迟时不清理。

### 恢复已有草稿的 Release

原运行使用旧 commit，重跑不会加载新的 workflow。使用 `release.yml` 的 `resume_run_id` 恢复已有 Draft：

```bash
gh workflow run release.yml --repo yee94/yuri --ref main \
  -f version=0.1.0 -f resume_run_id=40268802312
```

恢复入口校验原 Release run、tag commit、桌面双架构 Linux/macOS/Windows、Android、npm 的构建与发布记录。草稿中 Linux 构建或上传未完成时，用恢复分支的 `packages/web/scripts/portable/Dockerfile` 和原 tag 源码重建双架构安装包，冒烟测试及上传成功后才能发布。稳定版还要求 IPA 已成功上传，iOS 仅允许旧的外测送审步骤失败。复用原始 build number 和现有安装包，继续原 commit 的 Relay 镜像、资产完整性校验、正式 Release 和同版本 OTA。若原运行的 NSH Android 任务失败，恢复入口先确认 NSH TestFlight 已分发或原运行明确跳过 iOS，再用原 tag 源码和构建号重跑 NSH Android 的构建、签名和上传。正常发布与恢复共用同一套 finalize 步骤，清理过期 Android 版本化资产，并校验该版本应有的发行资产。恢复运行沿用原 tag。

同一入口也可恢复 GitHub Release 已公开、但 `finalize-release` 的 `Deploy update service to Vercel` 失败的运行：必须有原运行发布 Release 成功的步骤记录，且唯一失败步骤为该部署。无需撤回 Release、移动 tag 或重复上传 IPA。修复 workflow 后从 `main` 传入原 `resume_run_id`；直接 rerun 旧运行不会加载新的 workflow。稳定版 finalize job 显式安装 Bun 1.3.14，供 Vercel 按 `bun.lock` 打包 Node Functions 时使用，即使更新服务自身没有包依赖也不能省略。

恢复脚本遍历 Release 分页以检查同 tag 是否唯一，但通过 `gh --jq` 只返回目标 tag 的 ID、tag 和 draft 状态；不把历史正文与资产列表传入 Node 子进程缓冲区，避免历史版本增多后触发 `ENOBUFS`。

CI 每次关联新构建后保留外测组最近三个构建，并通过 App Store Connect API 移除更旧的组关联。Apple 的 TestFlight App Review 采用滚动 24 小时提交额度；额度耗尽时构建保持在外测组并记录为 `deferred-submission-limit`，GitHub Release 继续完成，后续构建在额度恢复后重新提交。同一版本 train 已有构建在审时记录为 `deferred-train-in-review`，同样不挡住 GitHub Release。

手动运行 `release.yml` 时，提供版本号；该 workflow 会执行桌面端和 Android 发布。`dry_run=true` 会保留 Draft Release，用于验证构建和产物：

```bash
gh workflow run release.yml \
  --repo yee94/yuri \
  --ref main \
  -f version="$VERSION" \
  -f dry_run=true
```

Android 构建依赖以下 GitHub Secrets：

- `ANDROID_KEYSTORE_BASE64`
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_ALIAS`
- `ANDROID_KEY_PASSWORD`

## 发布验证

查看 Release workflow：

```bash
gh run list --repo yee94/yuri --workflow release.yml --limit 3
gh run watch <run-id> --repo yee94/yuri
```

发布完成后确认 Release 状态和 Android 资源：

```bash
gh release view "v$VERSION" --repo yee94/yuri
gh release view "v$VERSION" --repo yee94/yuri --json isDraft,isPrerelease,assets
```

正式 Release 应满足以下结果：

- `isDraft` 为 `false`。
- assets 包含 `.apk` 和 `.aab`。
- 最新稳定 Release 的 APK asset 具有 `.apk` 后缀。
- npm 上存在 `@yuriai/web@$VERSION` 与 `@yuriai/relay-server@$VERSION`（稳定版在 `latest`，prerelease 在 `beta`）。

Android 客户端通过 `https://api.github.com/repos/yee94/yuri/releases/latest` 获取最新稳定 Release，并使用第一个 `.apk` asset 的 `browser_download_url` 作为下载地址。

公开下载和 iOS 安装入口统一使用 Yuri Native 外测链接 `https://testflight.apple.com/join/rT1dvHjm`。已有 YuriAI 用户通过此链接会安装独立的 Yuri Native App，原有 YuriAI 测试构建仍可通过其 TestFlight 群组访问。

## 常见恢复路径

### `Extract changelog for release` 失败

补充匹配版本号的 `CHANGELOG.md` 段落，提交并推送到 `main`，然后手动重跑 `release.yml`。该 workflow 会在当前 `main` 提交上构建同版本 Release。

**手动重跑命令**（当前 workflow 接受必填 `version` 与可选 `dry_run`）：

```bash
gh workflow run release.yml \
  --repo yee94/yuri \
  --ref main \
  -f version="$VERSION"
```

**日志查看**（避免上下文污染，不在此对话里拉取和解析 log 原文）：

```bash
gh run list --repo yee94/yuri --workflow release.yml --limit 3
gh run view <run-id> --repo yee94/yuri
# 只看失败步骤的日志摘要，不拉全量 log
gh run view <run-id> --repo yee94/yuri --log-failed | tail -50
```

### Android job 未执行

tag push 会包含 mobile-release。手动触发时使用 `release_scope=all`。运行详情中的 `mobile-release` job 应显示 `success`，其中的 `Upload Android artifacts to GitHub Release` 步骤应显示 `success`。

### Android APK 未出现在 Release assets 中

检查 `mobile-release` 的 `Build signed Android release`、`Upload Android artifacts` 和 `Upload Android artifacts to GitHub Release` 三个步骤。前两个步骤产出 APK/AAB，第三个步骤通过 `gh release upload` 附加到 Release。

### `finalize-release` / `Verify complete release asset inventory` 失败

`finalize-release` 按 `release.yml` 的 `expected` 清单逐项核对 Draft Release。Linux 要有两种架构的完整包、精简包和对应校验文件。NSH Android 只发布 `YuriNative-$VERSION-android-arm64.apk`，上传前检查 APK 仅包含 `arm64-v8a`。以下旧版资产仅用于排查历史发布重试问题。

- `Yuri-$VERSION-$RUN_NUMBER-android.aab`
- `Yuri-$VERSION-$RUN_NUMBER-android.apk`

同名资产（如 `app-release.apk`、桌面安装包）上传时会被覆盖；但 Android 版本化文件名包含 `run_number`，**不会**被后续运行覆盖。

因此，只要同一版本经历过多次 Release 运行（先 `workflow_dispatch` 再 tag push、或多次手动重跑），旧的 `-NN-android.*` 会留在 Draft 上。典型报错：

```text
Expected exactly 16 release assets, found 18: ... Yuri-1.16.32-72-android.aab, ... Yuri-1.16.32-73-android.aab ...
```

**v1.16.32 实况：** 第一次 `workflow_dispatch` 已上传 build `72` Android 资产；后续 tag push 运行号变成 `73` 又上传一套；`finalize` 因多出旧资产失败，Draft 无法转正式。

**恢复步骤：**

1. 确认 Draft 仍在，并找出应保留的最新 Android build number（通常等于失败那次 run 的 `run_number` / 日志里的 `BUILD_NUMBER`）：

   ```bash
   gh release view "v$VERSION" --repo yee94/yuri
   gh run view <run-id> --repo yee94/yuri --log-failed | tail -80
   ```

2. 删除同版本下**过期**的 Android 版本化资产（保留最新 `run_number` 那一套，以及 `app-release.aab` / `app-release.apk`）：

   ```bash
   # 列出资产与 id
   gh api "repos/yee94/yuri/releases/tags/v$VERSION" --jq '.assets[] | {id,name}'

   # 删除过期的版本化 Android 资产（示例：去掉 72，保留 73）
   gh api -X DELETE "repos/yee94/yuri/releases/assets/<asset-id>"
   ```

3. 当前发布清理后资产数应为 17（引入自包含 Linux CLI 之前的历史发布为 13），再只重跑失败的 `finalize-release`（不必整条 Release 全量重跑）：

   ```bash
   gh run rerun <run-id> --repo yee94/yuri --failed
   ```

4. 若再次全量重跑同版本 Release，会再次产生新的 `run_number` 并追加新的 `-NN-android.*`。**重跑前先删掉旧的版本化 Android 资产**，或接受还要再做一次步骤 2–3。

**预防：**

- 同一 `$VERSION` 优先只走一次入口：tag push **或** 一次 `workflow_dispatch`，不要先手动 dispatch 再建同版本 tag。
- 若某次运行已成功上传 Android、但桌面端失败：优先 `gh run rerun <run-id> --failed`（同一 `run_number`，不会追加新的 `-NN-android.*`），不要另开一次同版本 Release。
- 发布后若 `isDraft=true`，先看 `finalize-release` 是否卡在资产数量/旧 build number，而不是立刻切下一个 patch 版本。

### `finalize-release` / `Publish release` 失败（`tag_name already_exists`）

症状日志：

```text
↪️ Using release <draft-id> for tag vX.Y.Z instead of duplicate draft <new-id>
error finalizing release: ... "already_exists","field":"tag_name"
```

根因：`softprops/action-gh-release` 在 `draft: false` + 仅 `tag_name` 时可能**新建**一个空的 published Release，再试图 undraft 已有资产的 draft，于是同 tag 撞车。仓库里会出现：

- 一个 **draft**（含完整桌面/Android 资产，名称通常为 `Yuri vX.Y.Z`）
- 一个 **published 空 Release**（0 assets，名称常为 `vX.Y.Z`）

当前 workflow 已改为对 `create-release` 输出的 `release_id` 做 `PATCH draft=false`，避免再创建。

若历史 run 已留下重复 Release：

```bash
# 列出同 tag 的 draft / published
gh api repos/yee94/yuri/releases --jq '.[] | select(.tag_name=="v'"$VERSION"'") | {id,tag:.tag_name,name,draft,assets:(.assets|length)}'

# 删除空的 published 重复项
gh api -X DELETE "repos/yee94/yuri/releases/<empty-published-id>"

# 将含资产的 draft 正式发布（beta 保持 prerelease=true）
gh api --method PATCH "repos/yee94/yuri/releases/<draft-id>" -F draft=false -F prerelease=true
```

不要对已成功上传资产的同版本再开一次全量 Release；修好重复项后，后续新版本走正常 tag push 即可。
### Windows / Linux `Install dependencies` 失败（镜像解包）

桌面构建偶发在 `bun install` 阶段失败，日志常见从 `mirrors.tencent.com/npm/...` 拉取 `app-builder-bin` 后解包失败。这会导致该平台产物缺失，`finalize-release` 被跳过，Draft 保留。

处理：对**同一次** run 执行 `gh run rerun <run-id> --failed`。若 Android 已上传成功，这种同 run 重跑不会改 `run_number`，一般不会触发上一节的资产膨胀问题。

## Mobile OTA releases (beta + stable)

Capacitor 移动端支持 **web bundle OTA**（Capgo-style，自托管在 update-service / EdgeOne）。原生壳变更仍走完整 `v*` 发布。**beta 与 stable 两个通道均已 OTA 可用**：各自独立 manifest，壳在 `mobile:sync` 时通过 `YURI_OTA_CHANNEL` 烘焙通道。

### Tag 命名空间

| Tag | 含义 | Workflow |
|---|---|---|
| `mobile-beta/vX.Y.Z-beta.N` | 仅发布桌面与移动端 **beta** 通道资源 OTA | `.github/workflows/mobile-beta-ota.yml`（name: Shared Desktop and Mobile OTA Release） |
| `mobile-stable/vX.Y.Z` | 仅发布 **stable** 通道 web bundle OTA | 同上 |
| `vX.Y.Z-beta.N` / `vX.Y.Z` | 完整原生壳 + 桌面等正式发布 | `.github/workflows/release.yml` → `mobile-release`（`ota_channel`：beta / stable） |
| `relay/vX.Y.Z` / `relay/vX.Y.Z-beta.N` | 仅发布 Relay npm + Docker | `.github/workflows/relay-release.yml`（调用 `relay-docker.yml`） |

OTA tag 会创建 **GitHub prerelease**（`mobile-beta/v…` 或 `mobile-stable/v…`），仅作灾难恢复归档（zip + 对应 channel json）。**禁止**成为 `/releases/latest`，也**禁止**写入稳定桌面/Android 自动更新 feed。

桌面指纹对照 `mobile-release-plan` 选出的最近可达原生 tag：仅 UI 独占的锁定依赖及其传递依赖变化时，沿用该 tag 的 lock 字节，兼容既有线上指纹。所有非 UI workspace 的依赖（含开发、可选、peer、别名与传递依赖）仍保守保护；共享依赖、未知解析或锁格式变化使用当前 lock，不能借此通过 OTA-only。壳源码和原有其他指纹输入仍使用当前文件，不受此归一化影响。

### 客户端可检测性验证（detectability probe）

每次 OTA 发布部署后，CI 会用 `scripts/mobile-ota/verify-detectability.mjs` 对 **EdgeOne** 探活 `POST /v1/mobile/update/check`，失败即让发布 fail（带 ~3 分钟边缘缓存重试）。脚本先断言**双 fixture**（新式版本门 / 存量无门），再打线上。设备优先打 EdgeOne，只探 Vercel 会漏掉国内入口的 resolver 回归。

此前还必须通过 `verify-distribution.mjs --snapshot <本次快照> --base <origin>`：EdgeOne 下载并逐字节校验所有保留的移动端/桌面 ZIP（含回滚、其他主版本和加密包），并验证 Range 续传。EdgeOne 加 `--require-local`，要求新的 `/ota-distribution.json` 与实际文件一致且无 `x-ota-proxy`。旧代理即使能检查更新、下载成功也不能冒充本地完整分发。EdgeOne 构建等待最多约 7.5 分钟重试（不含传输耗时），未完成让发布失败。

**Fixture A**（manifest 带 `minShellReleaseVersion: "1.18.3"`，active `1.18.3-beta.2`）：

1. **旧 iOS 壳**：`nativeVersion: "1.18.2"`（剥离）+ `currentBundleId: "builtin"` → `install_native_required`
2. **旧 Android 壳**：`currentBundleId: "1.18.2-beta.50"` → `install_native_required`
3. **新壳**：`currentBundleId: "1.18.3-beta.1"`、`nativeBuild: 21`（故意很小）→ `apply_ota`（证明 build 号不再参与判定）
4. **已在包上**：`currentBundleId: "1.18.3-beta.2"`（= active releaseVersion）→ `none`

**Fixture B**（存量 manifest，无 `minShellReleaseVersion`）：`nativeBuild: 21` + 旧 web 版本 → `apply_ota`（无门放行；即便遗留 `platforms.*.minNativeBuild` 也不再抬门）。

线上探活的四画像沿用同一套版本门语义：有 `minShellReleaseVersion` 时旧壳重装，无门时旧壳 `apply_ota`；`nativeBuild` 故意填小以回归「两把计数器错位」类误判。**稳定 native**（门 = active，无 prerelease）的「新壳」画像是 `builtin` + 同版本 `nativeVersion`，解析为已内嵌 web，期望 `none`（不是 `apply_ota`）。**beta native** 同形画像仍期望 `apply_ota`（beta 不能从 builtin 证明已内嵌）。

这保证「发布了」等于「客户端检测得到」：灰度桶、版本门抬升、降级保护、iOS 剥离版本号等任一环节回归都会在发布时暴露，而不是等用户设备发现。本地可手动跑同款验证（`--fixtures-only` 只验画像表）。

### 通道烘焙（shell channel）

- `packages/mobile/capacitor.config.ts` 在构建时读 `YURI_OTA_CHANNEL`：`stable` → stable，其它/缺省 → beta。写入 `YuriOTA.channel` 与 `CapacitorUpdater.defaultChannel`。
- `release.yml` 调用 `mobile-release` 时：含 `-` 的 prerelease → `ota_channel: beta`；纯 semver → `ota_channel: stable`。
- 默认构建（TestFlight / 侧载）保持 beta；商店稳定壳走 stable。
- 运行时覆盖（用户开关）：设置 → 关于里的「加入 Beta 更新渠道」开关把 `otaChannelOverride`（`useUIStore`，localStorage 持久化）写入 `beta`/`stable`，检查请求按 `override ?? 烘焙值` 生效。设备从 beta bundle 切回 stable 时，更新服务允许跨渠道回退（决策带 `isChannelRollback: true`，见 `deploy/update-service/README.md`），客户端确认后走正常 OTA 下载/重启流程。

### OTA 资格（eligibility）

打 `mobile-beta/*` / `mobile-stable/*` 前在仓库根目录运行：

```bash
node scripts/mobile-release-plan.mjs --json
```

- `mode: "ota"`：允许 OTA。
- `mode: "native"`：必须改用普通 `v*` tag。

判定规则：

1. **Native fingerprint**：相对最近的 `vX.Y.Z` / `vX.Y.Z-beta.N` tag，`packages/mobile/ios/**` 与 `packages/mobile/android/**` 是否有变更。下列 **生成物** 不计入 fingerprint：
   - `ios/App/App/capacitor.config.json`
   - `ios/App/Podfile.lock`
   - `android/app/src/main/assets/capacitor.config.json`
   - `android/capacitor.settings.gradle`
   - `android/app/capacitor.build.gradle`
   - `capacitor.config.ts` **也不**计入（可热更新 OTA 配置）；桥接安全由 contracts 保证。`android/variables.gradle` **计入** fingerprint（手写配置）。
2. **Bridge contracts**：`packages/mobile/contracts/` 声明各自定义插件的 method/event 表面，脚本会与 Swift/Java 源码比对。任一缺失/多余 → `bridge_contract_changed` → 必须原生发布。

### OTA 发布流程

1. 确认 `mobile-release-plan` 为 `ota`。
2. 打并推送 tag（示例）：

   ```bash
   git tag "mobile-beta/v1.18.2-beta.26"
   git push origin "mobile-beta/v1.18.2-beta.26"
   # 或 stable：
   git tag "mobile-stable/v1.18.3"
   git push origin "mobile-stable/v1.18.3"
   ```

3. `mobile-beta-ota.yml`（Shared Desktop and Mobile OTA Release）：
   - `release-plan`：从 tag 推导 `CHANNEL`（`mobile-beta/` → beta，`mobile-stable/` → stable）与 `VERSION`；再次校验资格；非 ota 则失败并提示改用 `v*`。
   - `build-ota`：`bun run --cwd packages/mobile build`（web 构建 + prepare，**不含** `cap sync`）→ `@capgo/cli bundle zip` → 可选 `CAPGO_PRIVATE_KEY_V2` 加密 → 24 MiB 上限 → `scripts/mobile-ota/assemble-snapshot.mjs --channel $CHANNEL`。默认灰度：双通道均 `100`（可 `workflow_dispatch` 覆盖 `rollout_percent`）。
   - `deploy`：先把 ZIP 上传到 GitHub `ota-bundles`，再提交同一快照的清单触发 EdgeOne 构建。EdgeOne 验证通过后，若 `YURI_OTA_WRITE_VERCEL=true`，CI 另行写入并验证 Vercel；镜像失败不阻塞发布。
   - `archive`：GitHub **prerelease** 挂 zip 与对应 channel json。

端点契约见 `deploy/update-service/README.md`（`/ota/channels/{beta,stable}.json`、`/ota/bundles/<id>.zip`、`POST /v1/mobile/update/check`）。仓库内种子：`deploy/update-service/ota/channels/beta.json` 与 `stable.json`。

### Full-snapshot 部署与并发

Vercel/EdgeOne 部署会 **整包替换** 静态输出。因此每次 assemble / rollout snapshot 必须包含：

- 目标通道的新 manifest + 其 active/rollback zip
- **另一通道** 的线上 manifest 镜像（404 → 写入 null-seed，避免删掉对方通道）+ 其引用的 zip

OTA release 与 rollout 共用 concurrency group `mobile-ota-production`（`cancel-in-progress: false`），串行化所有生产 OTA 部署，避免 beta/stable 交错部署时用过期镜像覆盖新近写入的另一通道。

稳定版 `finalize-release` 共用该锁。显式跳过 OTA 时，EdgeOne 仍刷新稳定版检查清单，保留当前 OTA 状态。配置 `YURI_OTA_WRITE_VERCEL=true` 可同时维护 Vercel；未配置时不需要 Vercel 凭据。

**OTA ZIP 不再放在 Vercel**：GitHub prerelease `ota-bundles` 存放内容寻址 ZIP。CI 从 EdgeOne 读当前发布状态；迁移前的 ZIP 在 GitHub 返回 404 时从 EdgeOne 现有静态文件补齐。

### 灰度 / 暂停 / 回滚 / 跨通道 promote

GitHub Actions → **Shared Desktop and Mobile OTA Rollout**（`mobile-beta-rollout.yml`）`workflow_dispatch`：

| action | 作用 |
|---|---|
| `promote` | 设置指定 `channel` 的 `activeBundle.rolloutPercent` |
| `pause` | `rolloutPercent = 0` |
| `rollback` | 将 `rollbackBundleIds[0]` 升为 active，当前 active 退入 rollback 队列（最多保留 2 个） |
| `set-native-target` | 更新 `nativeTargets.ios|android` |
| `set-min-shell-release-version` | 设置或清除 `activeBundle.minShellReleaseVersion`（传空字符串清除）。端内「一键 OTA」vs「跳转重装」的版本门 |
| `set-min-native-build` | **DEPRECATED**。设置 `activeBundle.platforms.<platform>.minNativeBuild`（可升可降）。服务端判定已不再读取该字段；仅保留用于修复线上存量 manifest |
| `promote-channel` | 将 `--from`（通常 beta）已验证的 activeBundle **原样**拷到 `--to`（通常 stable），仅换 `rolloutSalt` / `rolloutPercent`（默认 100）；内容寻址 zip 可复用 |
| `refresh-distribution` | 保留线上版本、generation、灰度、原生目标及引用包，重新构建 EdgeOne；按配置选写 Vercel，无须重发 App |

本地等价（写出 snapshot，再由 CI/人工部署）：

```bash
node scripts/mobile-ota/rollout.mjs --action pause --channel beta --out /tmp/ota-snap
node scripts/mobile-ota/rollout.mjs --action promote --channel stable --percent 25 --out /tmp/ota-snap
node scripts/mobile-ota/rollout.mjs --action rollback --channel beta --out /tmp/ota-snap
node scripts/mobile-ota/rollout.mjs --action promote-channel --from beta --to stable --percent 100 --out /tmp/ota-snap
```

`release.yml` 在 `mobile-release` 成功后还会跑 `mobile-native-targets`：先把**本轮同版本 web bundle** 写成该通道的 `activeBundle`。壳门下限字段是 `activeBundle.minShellReleaseVersion`（版本语义，端内「一键 OTA」vs「跳转重装」的分界）**只由 `mode: native` 决定**，与是否发布 OTA / 安装包解耦：`mode: ota` 时不新写门（透传既有门），已装且满足门的壳继续走 `apply_ota`；`mode: native` 时写成**本轮发布版本号** `$VERSION`。`github.run_number` 仍用于 `nativeTargets.*.build` / 资产命名，但**不再参与端内更新判定**。共享清单沿用已有的 `nativeTargets.ios`，因为新 YuriAI 构建通过内测组分发。`nativeTargets.android` 仅 `mode: native` 时前移。客户端是否打开外链只看检查协议的 `primaryAction` + `native.installUrl`，不要本地拼 GitHub。

稳定版与 beta `v*` 都会前移指针。后续纯 web 的 `mobile-beta/*` / `mobile-stable/*` 仍可单独发更高版本 OTA；assemble 会拒绝比当前 active 更旧的包。

### 加密与体积门禁

- 可选 Secret `CAPGO_PRIVATE_KEY_V2`：存在时对 zip 做 Capgo encryption v2，manifest 写入 `sessionKey` + 加密载荷 checksum（CLI 产出的 opaque 字符串，不可重算）。
- 无密钥时走明文 zip，`checksum` 为 **纯 64 位 hex（无 `sha256:` 前缀）**——原生插件按字面值比较自身摘要，带前缀会导致下载校验失败。脚本会自动剥掉输入的前缀。
- 检查端点对加密 bundle 同时返回 `session_key` 与 `sessionKey` 两个键：Android 解析 `sessionKey`，iOS 解析 `session_key`。
- 回滚加密 bundle 属于已知限制：回滚 zip 只能携带明文摘要，配置了公钥的壳无法校验，会自动回退到上一个成功 bundle。
- zip **必须 < 24 MiB**。CI 上传 ZIP 后，`scripts/mobile-ota/commit-edgeone-manifests.sh` 把两个 channel manifest 提交到 `main` 并触发 EdgeOne 构建。ZIP 不进 git。
- EdgeOne 用 Git checkout 的两通道清单和 CHANGELOG，从 GitHub 获取所有主版本的 active/rollback ZIP，验证后输出完整 `dist/`。构建失败时保留旧部署。
- EdgeOne **刻意输出** `ota/bundles/` 和 `CHANGELOG.md` 覆盖旧代理；check 和 Capgo 接口只读本地，完整下载和 Range 续传均由静态服务处理，不再运行时回源 Vercel。旧白名单代理仅兼容不在当前保留快照内的历史路径，不能通过新发布门禁。用户原来的 EdgeOne 下载域名和路径不变，不需重装 App。
- 仅改清单/下载分发可用 `refresh-distribution`，重试 EdgeOne 或补写可选的 Vercel 镜像，无须改变版本或 generation。

### 通道隔离保证

- OTA 只写 `/ota/channels/{beta,stable}.json`、EdgeOne `/ota/bundles/*` 与 `ota-bundles` Release 资产，不修改 `release-manifest.json` 或 `/desktop/latest*.yml`。
- `mobile-beta/*` / `mobile-stable/*` GitHub Release 始终 `prerelease: true`，不会成为 Latest。
- 拉取线上 manifest 时：HTTP **404** 可从 generation 0 起步（并仍镜像另一通道）；**5xx / 其它错误必须中止**，禁止静默清空线上通道。

### 灾难恢复

若 Release 已发布、但 OTA 因旧包 `404` 失败，检查该内容寻址 ZIP 是否存在于 GitHub 或当前 EdgeOne 静态部署。补齐 ZIP 后重试 OTA，不要移动 tag 或清空回滚记录。

使用 `vercel rollback` 后，Vercel 会暂停生产域名的自动分配。新快照构建成功并不代表自定义域名已经切换；先检查新部署的独立 URL，再用 `vercel promote <新部署 URL> --yes` 恢复域名与后续自动发布。若旧 tag 的 OTA job 把稳定 feed 覆盖为旧版，用当前 `main` 的 feed 构建更新服务，并原样覆盖最新完整 OTA 快照后再部署；不要重发安装包或改变已发布 tag。

1. GitHub prerelease `mobile-beta/v…` / `mobile-stable/v…` 上的 zip + channel json 可重新 assemble / 手动 overlay。
2. `mobile-beta-rollout.yml` → `rollback` 将上一 generation 的 bundle 重新激活（内容寻址 zip 会从生产拉回 snapshot）。
3. 若 GitHub 缺少旧 bundle，检查当前 EdgeOne 静态副本是否仍完整。
