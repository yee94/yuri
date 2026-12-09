---
description: Publish an Yuri GitHub Release; usage: /release [version] [dry-run]
agent: build
---

先阅读 `docs/RELEASING.md` 并取得外部所有权、签名和真实安装产物的验证证据。候选身份尚未验证时保持发布阻塞；完成验证后才可设置 `YURI_RELEASE_IDENTITIES_VERIFIED=true`。首次品牌迁移走完整原生发布，显式配置更新权威源与镜像，随后执行既有发布步骤。

You are releasing Yuri from this repository. Follow @docs/RELEASING.md. Treat @.github/workflows/release.yml as the native-release contract and @.github/workflows/mobile-beta-ota.yml as the shared desktop/mobile OTA contract. Beta / prerelease rules in @docs/RELEASING.md section `Beta / prerelease` are mandatory.

Arguments: `$ARGUMENTS`

When the user asks to ship, update, or push a **beta** or new version, classify the artifact first (`docs/RELEASING.md` § 先选产物). **Default to a `v*` tag** so macOS, Windows, Linux, and Android APK artifacts exist. Do not switch to `mobile-beta/v*` just because `mobile-release-plan` is `ota`.

Accept an optional semantic version in `X.Y.Z` or `X.Y.Z-prerelease.N` form, followed by an optional `dry-run` token. When no version is provided: for an explicit beta request, increment the highest existing `X.Y.Z-beta.N` (must be newer than the live OTA `activeBundle.releaseVersion`); otherwise read the highest **stable** (`X.Y.Z`) version from the five release manifests and increment its patch component by one. Do not auto-increment into a `-beta` / prerelease unless the user explicitly asked for a beta or prerelease version.

Workflow:

1. Inspect the worktree and recent release/tag state. Run `node scripts/mobile-release-plan.mjs --json`. Choose the artifact:
   - **Default new version** → **native**: tag `v$VERSION`. This builds desktop + APK + npm and publishes the same-version OTA via `mobile-native-targets`, so first-time downloaders still get installers. TestFlight follows the plan mode: `mode: native` betas upload iOS to internal TestFlight (the shell changed, testers need it); `mode: ota` betas skip iOS. Stable always uploads iOS and publishes the external TestFlight group.
   - **NSH native shell fingerprint gate (mandatory before pushing a `v*` tag)**: Run `node packages/nsh/scripts/ota-shell-fingerprint.mjs` (mobile) and `node packages/nsh/scripts/ota-shell-fingerprint.mjs desktop` (desktop, when desktop OTA epoch is configured) and compare with the GitHub Actions repository variables (`YURI_NSH_OTA_*` / `YURI_NSH_DESKTOP_OTA_*`). If a shell fingerprint changed, **update the repository variables BEFORE pushing `v$VERSION`** so `create-release` passes and installers bake the new epoch.
   - **OTA-only** `mobile-beta/v$VERSION` (or `mobile-stable/v$VERSION`) only when the user explicitly wants an installed-app Capacitor/Electron web update and no installers. No iOS / TestFlight.
   - **NSH OTA-only (PC + Mobile)** `nsh-beta/v$VERSION` (beta) or `nsh-stable/v$VERSION` (stable) when the user targets only installed NSH PC + Mobile clients and both shell fingerprints match (skips all Rust/Xcode/Windows/APK/npm builds). Use `docs/RELEASING.md` § 仅 NSH OTA.
   - **Relay releases are independent** (`relay-native/v*` / `relay/v*`, bumped via `bun run version:bump:relay -- "$VERSION"`). `v*` no longer builds or publishes Relay packages/images.
   - To retro-upload iOS for a beta that shipped without it but turns out to need the native shell, dispatch `mobile-release.yml` with `build_ios=true`, `publish_external_testflight=false`, `build_android=false`, and the original `version_name` / `build_number`.
2. Set `VERSION` from the argument or the rule above. Include all current worktree changes in the release commit.
3. Classify the channel:
   - **Stable:** `X.Y.Z` with no `-` suffix.
   - **Beta / prerelease:** any semver with a `-` suffix (e.g. `1.16.94-beta.2`). Prefer `-beta.N` for intentional betas.
4. Run `bun run version:bump -- "$VERSION"`.
5. Add the matching `## [$VERSION] - YYYY-MM-DD` section below `[Unreleased]` in @CHANGELOG.md. Draft user-facing release notes from the changes since the latest release tag and use the existing changelog style.
6. Stage all current changes and commit:
   - Default / native: `release: v$VERSION`, tag `v$VERSION`.
   - Explicit OTA-only: `release: mobile-beta/v$VERSION` (or `release: mobile-stable/v$VERSION`), tag only that OTA tag.
   - NSH OTA-only (PC + Mobile): `release: nsh-beta/v$VERSION` (or `release: nsh-stable/v$VERSION`), tag only that NSH OTA tag.
7. Push `main` and only the tag from step 6. `v*` selects full Release (without Relay), `mobile-beta/*` and `mobile-stable/*` select Shared Desktop and Mobile OTA Release, and `nsh-beta/*` / `nsh-stable/*` select the unified PC + Mobile NSH-only OTA job in Release.
8. When `dry-run` was requested, dispatch the workflow manually instead of creating or pushing a tag:

   ```bash
   gh workflow run release.yml --repo yee94/yuri --ref main -f version="$VERSION" -f dry_run=true
   ```

8. Do not monitor the Release workflow after triggering it.

## Beta / prerelease hard rules

Stable packaged clients must never be offered a beta through auto-update. When releasing a version that contains `-` (beta/rc/…):

- **Must** use a semver prerelease form such as `X.Y.Z-beta.N`. Never ship a beta as a plain `X.Y.Z` tag.
- **Must** rely on `release.yml` marking the GitHub Release as `prerelease: true` so it does **not** become `/releases/latest`.
- **Must not** write, commit, or push `deploy/update-service/release-manifest.json` to the beta version. That file is the stable Vercel JSON update feed; `write-release-manifest.mjs` and finalize-release already skip prereleases — do not bypass them.
- **Must not** manually promote a beta to Latest (`gh release edit … --latest`) or clear its prerelease flag unless the user explicitly converts it into a stable release.
- Stable OTA, Discord “latest”, and Android “latest APK” contain stable releases only. Desktop uses the shared OTA channel manifest; beta selection and beta→stable rollback follow the user's About switch. Release CI no longer publishes Electron `latest*.yml`.
- Shared desktop/mobile OTA must pass mobile eligibility and the desktop shell/backend fingerprint gate. NSH-only OTA uses the NSH beta shell fingerprint gate. Shell changes require a `v*` installer release. Shared OTA for a full release is published after the native release is public.
- After pushing a beta tag, if a previous beta was accidentally published as Latest, restore the newest stable release as Latest (`gh release edit vX.Y.Z --latest`) and confirm `release-manifest.json` and the stable OTA channel still contain stable releases.
- TestFlight tracks the native-shell requirement, not the tag: `mode: native` betas and all stable releases upload iOS (betas internal-only; external group and Beta App Review stay stable-only); `mode: ota` betas and `mobile-beta/*` tags skip iOS. The minNativeBuild floor (one-tap OTA vs reinstall prompt) rises only on `mode: native`, independent of OTA publishing.
- OTA detectability is a release gate, not a manual afterthought: `release.yml` / `mobile-beta-ota.yml` run `scripts/mobile-ota/verify-detectability.mjs` against Vercel and EdgeOne. Do not drop the iOS marketing-version profile (`currentBundleId` = stripped `CFBundleShortVersionString`). Beta-channel checks must use the running web bundle version, never the official marketing version.

Constraints:

- The current workflow accepts `version` and optional `dry_run`; it has no `release_scope` input.
- Never expose, print, or modify repository secrets or signing credentials.
- Execute the release flow without asking for confirmation during the command.
- Report the version, commit, tag, push result, workflow dispatch result, and whether the release is stable or prerelease.
- If a previous attempt for the same version left a Draft Release, read @docs/RELEASING.md section `finalize-release` / asset inventory before re-dispatching. Prefer `gh run rerun <run-id> --failed` over starting a second same-version Release; stale `Yuri-$VERSION-$RUN_NUMBER-android.*` assets will block publish.
