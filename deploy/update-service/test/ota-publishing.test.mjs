import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { createAssetZip } from '../../../scripts/zip-assets.mjs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'vitest';
import { selectOtaMajor } from '../lib/ota-manifest.js';
import { handleMobileUpdateCheck } from '../lib/ota-check.js';
import { promoteStableToBeta } from '../../../scripts/mobile-ota/channel-promotion.mjs';
import { parse as parseYaml } from 'yaml';

const exec = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

test('NSH OTA-only derives the installer version separately from the active package version', async () => {
  const workflow = parseYaml(await readFile(path.join(root, '.github/workflows/nsh-ota.yml'), 'utf8'));
  const build = workflow.jobs.release.steps.find(step => step.name === 'Build signed package and manifest').run;
  const directory = await mkdtemp(path.join(tmpdir(), 'nsh-ota-version-'));
  const installerUrl = 'https://github.com/yee94/yuri/releases/download/v0.4.0-beta.19/YuriNative-0.4.0-beta.19-android.apk';
  const run = async (manifestVersion, releaseVersion, releaseTag = '', androidUrl = installerUrl) => {
    await writeFile(path.join(directory, 'previous.json'), JSON.stringify({
      version: manifestVersion, package: { version: '0.4.0-beta.20', build: 1119 },
      platforms: { android: { url: androidUrl } },
    }));
    return exec('bash', ['-c', `
      git() {
        if [[ "$1" == show ]]; then
          case "$2" in
            */last-build) printf '1119\\n' ;;
            */latest.json) cat "$RUNNER_TEMP/previous.json" ;;
          esac
        fi
      }
      gh() { [[ "$1" == api ]]; }
      node() {
        if [[ "$1" == packages/nsh/scripts/build-ota-release.mjs ]]; then
          printf '%s\\n' "\${YURI_NSH_OTA_INSTALLER_VERSION:-}" "$YURI_NSH_ANDROID_INSTALL_URL"
        else
          command node "$@"
        fi
      }
      ${build}
    `], { cwd: root, env: {
      ...process.env, RUNNER_TEMP: directory, CHANNEL: 'beta', OTA_EPOCH: '10', OTA_ONLY: releaseTag ? '0' : '1',
      OTA_ORIGIN: 'https://example.com', RELEASE_TAG: releaseTag, YURI_NSH_OTA_NATIVE_ONLY: '0',
      GITHUB_REPOSITORY: 'yee94/yuri',
      YURI_NSH_RELEASE_BUILD: '1120', YURI_NSH_RELEASE_VERSION: releaseVersion,
      MANIFEST_SECRET: 'fixture', RELEASE_SECRET: 'fixture', RELEASE_CERT: 'fixture',
    } });
  };
  try {
    const fromLegacy = await run('0.4.0-beta.20', '0.4.0-beta.21');
    assert.equal(fromLegacy.stdout.trim(), `0.4.0-beta.19\n${installerUrl}`);
    const fromSeparated = await run('0.4.0-beta.19', '0.4.0-beta.21');
    assert.equal(fromSeparated.stdout, fromLegacy.stdout);
    const fromReleasePage = await run('0.4.0-beta.19', '0.4.0-beta.21', '', 'https://github.com/yee94/yuri/releases/tag/v0.4.0-beta.19');
    assert.equal(fromReleasePage.stdout.trim(), '0.4.0-beta.19\nhttps://github.com/yee94/yuri/releases/tag/v0.4.0-beta.19');
    await assert.rejects(() => run('0.4.0-beta.19', '0.4.0-beta.20'), /must advance the active version/);
    const fullRelease = await run('0.4.0-beta.19', '0.4.0-beta.21', 'v0.4.0-beta.21');
    const releasePage = 'https://github.com/yee94/yuri/releases/tag/v0.4.0-beta.21';
    assert.equal(fullRelease.stdout.trim(), `${releasePage}\n\n${releasePage}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(['mobile', 'desktop'])('NSH waits for both builds and blocks publication on %s failure', async failing => {
  const workflow = parseYaml(await readFile(path.join(root, '.github/workflows/nsh-ota.yml'), 'utf8'));
  const build = workflow.jobs.release.steps.find(step => step.name === 'Build signed package and manifest').run;
  const directory = await mkdtemp(path.join(tmpdir(), 'nsh-parallel-'));
  try {
    await assert.rejects(exec('bash', ['-c', `
      git() { if [[ "$1" == show ]]; then echo 1119; fi; }
      gh() { [[ "$1" == api ]]; }
      node() {
        local target=mobile other=desktop
        if [[ "$3" == */nsh-desktop-* ]]; then target=desktop; other=mobile; fi
        if [[ "$3" == *installers ]]; then return 0; fi
        touch "$RUNNER_TEMP/$target"
        for i in {1..100}; do
          if [[ -f "$RUNNER_TEMP/$other" ]]; then break; fi
          sleep 0.01
        done
        [[ -f "$RUNNER_TEMP/$other" ]] || return 2
        if [[ "$target" == "$FAILING" ]]; then return 3; fi
        sleep 0.1
        [[ -s "$YURI_NSH_OTA_RELEASE_SECRET_FILE" ]] && echo "$target" > "$RUNNER_TEMP/completed"
      }
      ${build}
    `], { cwd: root, env: {
      ...process.env, FAILING: failing, RUNNER_TEMP: directory, CHANNEL: 'beta', OTA_EPOCH: '10', DESKTOP_OTA_EPOCH: '3',
      NSH_OTA_TARGETS: 'both', OTA_ONLY: '0', OTA_ORIGIN: 'https://example.com', RELEASE_TAG: 'v0.4.0-beta.21',
      GITHUB_REPOSITORY: 'org/repo', YURI_NSH_OTA_NATIVE_ONLY: '0', YURI_NSH_RELEASE_BUILD: '1120',
      YURI_NSH_DESKTOP_OTA_SHELL_FINGERPRINT: 'fixture',
      MANIFEST_SECRET: 'fixture', RELEASE_SECRET: 'fixture', RELEASE_CERT: 'fixture',
    } }), { code: 1 });
    assert.equal((await readFile(path.join(directory, 'completed'), 'utf8')).trim(), failing === 'desktop' ? 'mobile' : 'desktop');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(['full', 'native-only', 'ota-only'])('NSH %s release updates compatible feeds', async (mode) => {
  const workflow = parseYaml(await readFile(path.join(root, '.github/workflows/nsh-ota.yml'), 'utf8'));
  const publish = workflow.jobs.release.steps.find(step => step.name === 'Publish signed channel and verify EdgeOne').run;
  const otaOnly = mode === 'ota-only';
  const nativeOnly = mode === 'native-only';
  const old = { version: '0.4.0-beta.18' };
  const installer = { version: '0.4.0-beta.19', platforms: { android: { url: 'https://example.com/yuri.apk' } } };
  const current = nativeOnly ? installer : { ...installer, package: { build: 1118 } };
  const currentSignature = nativeOnly ? 'installer' : 'package';
  const directory = await mkdtemp(path.join(tmpdir(), 'nsh-publish-'));
  const feeds = path.join(directory, 'deploy/update-service/nsh-ota');
  const runner = path.join(directory, 'runner');
  const verified = path.join(directory, 'verified');
  const writeManifest = async (folder, manifest, signature) => {
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'latest.json'), JSON.stringify(manifest));
    await writeFile(path.join(folder, 'latest.json.sig'), signature);
  };
  try {
    for (const feed of ['8/beta', '9/beta', '11/beta', '8/stable']) {
      await writeManifest(path.join(feeds, feed), old, 'old');
    }
    await writeManifest(path.join(runner, 'nsh-release/manifest'), current, currentSignature);
    if (mode === 'full') await writeManifest(path.join(runner, 'nsh-installers/manifest'), installer, 'installer');
    await exec('bash', ['-c', `
      git() { return 0; }
      node() {
        if [[ "$1" == */verify-ota-distribution.mjs ]]; then
          printf '%s\n' "$2" >> "$VERIFIED"
        fi
      }
      ${publish}
    `], { cwd: directory, env: {
      ...process.env, RUNNER_TEMP: runner, VERIFIED: verified, CHANNEL: 'beta', OTA_EPOCH: '10',
      OTA_ORIGIN: 'https://example.com', YURI_NSH_RELEASE_BUILD: '1118', YURI_NSH_OTA_NATIVE_ONLY: nativeOnly ? '1' : '0',
      YURI_NSH_RELEASE_VERSION: installer.version, OTA_ONLY: otaOnly ? '1' : '0',
      RELEASE_TAG: mode === 'full' ? `v${installer.version}` : '',
    } });
    const olderManifest = otaOnly ? old : installer;
    const olderSignature = otaOnly ? 'old' : 'installer';
    for (const [feed, manifest, signature] of [
      ['8/beta', olderManifest, olderSignature], ['9/beta', olderManifest, olderSignature],
      ['10/beta', current, currentSignature], ['11/beta', old, 'old'], ['8/stable', old, 'old'],
    ]) {
      assert.deepEqual(JSON.parse(await readFile(path.join(feeds, feed, 'latest.json'), 'utf8')), manifest, feed);
      assert.equal(await readFile(path.join(feeds, feed, 'latest.json.sig'), 'utf8'), signature, feed);
    }
    const checked = (await readFile(verified, 'utf8')).trim().split('\n').sort();
    const expected = (otaOnly ? ['10'] : ['1', '10', '2', '3', '4', '5', '6', '7', '8', '9']).map(epoch => `https://example.com/nsh-ota/${epoch}/beta`);
    assert.deepEqual(checked, expected);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('every OTA publication requires complete local EdgeOne downloads, including same-version distribution repair', async () => {
  const updateService = parseYaml(await readFile(path.join(root, '.github/workflows/update-service.yml'), 'utf8'));
  const steps = updateService.jobs.deploy.steps;
  const triggerIndex = steps.findIndex((step) => step.run?.includes('commit-edgeone-manifests.sh'));
  const verifyIndex = steps.findIndex((step) => step.run?.includes('verify-distribution.mjs'));
  assert.ok(triggerIndex >= 0 && verifyIndex > triggerIndex, 'update-service.yml must wait for complete EdgeOne distribution');
  const uploadIndex = steps.findIndex((step) => step.run?.includes('publish-bundle-release.sh'));
  assert.ok(uploadIndex >= 0 && uploadIndex < triggerIndex, 'update-service.yml must publish ZIPs before deploying EdgeOne');
  assert.match(updateService.jobs.deploy.env.GH_TOKEN, /GITHUB_TOKEN/);
  assert.match(updateService.jobs.deploy.env.OTA_BASE_URL, /vars\.YURI_OTA_MIRROR_URL/);
  const verify = steps[verifyIndex].run;
  assert.doesNotMatch(verify, /VERCEL/);
  assert.match(verify, /--base "\$OTA_MIRROR_URL" --require-local/);
  assert.match(verify, /--require-current-code/);
  assert.equal(steps[triggerIndex].env.EDGEONE_FORCE_DEPLOY, '1');
});

test('a full release builds native installers in parallel and publishes NSH OTA after finalization', async () => {
  const workflow = parseYaml(await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8'));
  const nshOta = workflow.jobs['nsh-ota'];
  assert.deepEqual(nshOta.needs, ['create-release', 'finalize-release']);
  assert.match(nshOta.if, /needs\.finalize-release\.result == 'success'/);
  assert.match(nshOta.if, /!inputs\.dry_run && !inputs\.skip_ota/);
  assert.equal(nshOta.uses, './.github/workflows/nsh-ota.yml');
  assert.equal(nshOta.secrets, 'inherit');

  const nshNative = workflow.jobs['nsh-native-beta'];
  assert.deepEqual(nshNative.needs, ['create-release', 'prepare-nsh-cli']);
  assert.deepEqual(workflow.jobs['build-desktop-native-macos'].needs, nshNative.needs);
  assert.equal(workflow.jobs['build-desktop-native-windows'].needs, 'create-release');
  assert.match(workflow.jobs['prepare-nsh-cli'].if, /cli_refresh != 'false'/);
  for (const job of [nshNative, workflow.jobs['build-desktop-native-macos']]) {
    assert.match(job.if, /!cancelled\(\).*needs\.prepare-nsh-cli\.result != 'failure'/);
  }
  assert.equal(nshNative.uses, './.github/workflows/nsh-native-beta.yml');
  assert.ok(workflow.jobs['finalize-release'].needs.includes('nsh-native-beta'));
});

test('service changes automatically refresh EdgeOne without publishing a new App or recursively deploying manifests', async () => {
  const workflow = parseYaml(await readFile(path.join(root, '.github/workflows/update-service.yml'), 'utf8'));
  assert.deepEqual(workflow.on.push.branches, ['main']);
  assert.ok(workflow.on.push.paths.includes('deploy/update-service/**'));
  assert.ok(workflow.on.push.paths.includes('!deploy/update-service/ota/channels/**'));
  assert.ok(workflow.on.push.paths.includes('!deploy/update-service/nsh-ota/**'));
  assert.ok(workflow.on.push.paths.includes('!deploy/update-service/release-manifest.json'));
  assert.equal(workflow.jobs.deploy.needs, 'verify');
  assert.equal(workflow.jobs.deploy.concurrency.group, 'mobile-ota-production');
  assert.equal(workflow.jobs.deploy.concurrency['cancel-in-progress'], false);
});

test('stable release service deployment preserves live OTA before replacing static output', async () => {
  const workflow = await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8');
  const finalize = workflow.slice(workflow.indexOf('\n  finalize-release:'));
  assert.match(finalize, /concurrency:\s+group: mobile-ota-production\s+cancel-in-progress: false/);
  const deploy = finalize.slice(finalize.indexOf('      - name: Deploy update service to Vercel'));
  assert.match(deploy, /node scripts\/mobile-ota\/rollout\.mjs --action snapshot --out/);
  assert.match(deploy, /cp -R "\$SNAPSHOT_DIR\/ota\/channels\/\." "\$STATIC_DIR\/ota\/channels\/"/);
  assert.ok(deploy.indexOf('--action snapshot') < deploy.indexOf('publish-bundle-release.sh'));
  assert.ok(deploy.indexOf('publish-bundle-release.sh') < deploy.indexOf('deploy --prebuilt --prod'));
});

test('Release workflow decouples Relay and routes both beta and stable NSH OTA-only tags without native builds', async () => {
  const workflow = parseYaml(await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8'));
  assert.ok(workflow.on.push.tags.includes('nsh-beta/v*-beta.*'));
  assert.ok(workflow.on.push.tags.includes('nsh-stable/v*'));
  assert.equal(workflow.on.workflow_dispatch.inputs.relay_only, undefined);
  for (const removed of [
    'publish-relay-docker-manual',
    'publish-relay-docker',
    'publish-relay-native-docker',
    'build-relay-native-npm-musl',
    'build-relay-native-npm-desktop',
  ]) {
    assert.equal(workflow.jobs[removed], undefined, `release.yml must not contain Relay job ${removed}`);
  }
  assert.match(workflow.jobs['create-release'].if, /!startsWith\(github\.ref, 'refs\/tags\/nsh-beta\/'\)/);
  assert.match(workflow.jobs['create-release'].if, /!startsWith\(github\.ref, 'refs\/tags\/nsh-stable\/'\)/);
  assert.equal(workflow.jobs['nsh-beta-ota-only'].uses, './.github/workflows/nsh-ota.yml');
  assert.equal(workflow.jobs['nsh-stable-ota-only'].uses, './.github/workflows/nsh-ota.yml');
  assert.equal(workflow.jobs['nsh-stable-ota-only'].with.channel, 'stable');
  assert.equal(workflow.jobs['nsh-stable-ota-only'].with.ota_only, true);
  assert.deepEqual(workflow.jobs['publish-npm'].needs, ['create-release', 'build-gateway-native-npm']);
  assert.ok(!workflow.jobs['finalize-release'].needs.includes('publish-relay-docker'));
  assert.ok(!workflow.jobs['finalize-release'].needs.includes('publish-relay-native-docker'));
});

test('NSH OTA publishes both mobile and desktop feeds when desktop epoch is configured', async () => {
  const workflow = parseYaml(await readFile(path.join(root, '.github/workflows/nsh-ota.yml'), 'utf8'));
  const publish = workflow.jobs.release.steps.find(step => step.name === 'Publish signed channel and verify EdgeOne').run;
  const old = { version: '0.4.0-beta.35' };
  const currentMobile = { version: '0.4.0-beta.35', package: { build: 1150 } };
  const currentDesktop = { version: '0.4.0-beta.35', package: { build: 1150 } };
  const directory = await mkdtemp(path.join(tmpdir(), 'nsh-publish-both-'));
  const feeds = path.join(directory, 'deploy/update-service/nsh-ota');
  const runner = path.join(directory, 'runner');
  const verified = path.join(directory, 'verified');
  const writeManifest = async (folder, manifest, signature) => {
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'latest.json'), JSON.stringify(manifest));
    await writeFile(path.join(folder, 'latest.json.sig'), signature);
  };
  try {
    await writeManifest(path.join(feeds, '16/beta'), old, 'old');
    await writeManifest(path.join(feeds, 'desktop/1/beta'), old, 'old-desktop');
    await writeManifest(path.join(runner, 'nsh-release/manifest'), currentMobile, 'mobile-sig');
    await writeManifest(path.join(runner, 'nsh-desktop-release/manifest'), currentDesktop, 'desktop-sig');
    await exec('bash', ['-c', `
      git() { return 0; }
      node() {
        if [[ "$1" == */verify-ota-distribution.mjs ]]; then
          printf '%s\n' "$2" >> "$VERIFIED"
        fi
      }
      ${publish}
    `], { cwd: directory, env: {
      ...process.env, RUNNER_TEMP: runner, VERIFIED: verified, CHANNEL: 'beta',
      OTA_EPOCH: '17', DESKTOP_OTA_EPOCH: '2', NSH_OTA_TARGETS: 'both',
      OTA_ORIGIN: 'https://example.com', YURI_NSH_RELEASE_BUILD: '1150', YURI_NSH_OTA_NATIVE_ONLY: '0',
      YURI_NSH_RELEASE_VERSION: '0.4.0-beta.36', OTA_ONLY: '1', RELEASE_TAG: '',
    } });
    assert.deepEqual(JSON.parse(await readFile(path.join(feeds, '17/beta/latest.json'), 'utf8')), currentMobile);
    assert.deepEqual(JSON.parse(await readFile(path.join(feeds, 'desktop/2/beta/latest.json'), 'utf8')), currentDesktop);
    assert.deepEqual(JSON.parse(await readFile(path.join(feeds, 'desktop/1/beta/latest.json'), 'utf8')), old);
    const checked = (await readFile(verified, 'utf8')).trim().split('\n').sort();
    assert.deepEqual(checked, [
      'https://example.com/nsh-ota/17/beta',
      'https://example.com/nsh-ota/desktop/2/beta',
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('NSH OTA collects previous same-epoch packages for delta patches and uploads generated .nshpatch assets', async () => {
  const workflow = parseYaml(await readFile(path.join(root, '.github/workflows/nsh-ota.yml'), 'utf8'));
  const build = workflow.jobs.release.steps.find(step => step.name === 'Build signed package and manifest').run;
  const upload = workflow.jobs.release.steps.find(step => step.name === 'Publish immutable NSH asset').run;
  const directory = await mkdtemp(path.join(tmpdir(), 'nsh-delta-workflow-'));
  try {
    const manifestPath = 'deploy/update-service/nsh-ota/65/beta/latest.json';
    const buildResult = await exec('bash', ['-c', `
      git() {
        if [[ "$1" == log ]]; then
          printf 'commit-a\\ncommit-b\\n'
        elif [[ "$1" == show ]]; then
          case "$2" in
            */last-build) printf '1299\\n' ;;
            commit-a:${manifestPath}) printf '{"version":"0.4.7-beta.11","package":{"version":"0.4.7-beta.12","build":1299},"platforms":{"android":{"url":"https://example.com/a"}}}' ;;
            commit-b:${manifestPath}) printf '{"version":"0.4.7-beta.11","package":{"version":"0.4.7-beta.11","build":1298},"platforms":{"android":{"url":"https://example.com/a"}}}' ;;
            FETCH_HEAD:${manifestPath}) printf '{"version":"0.4.7-beta.11","package":{"version":"0.4.7-beta.12","build":1299},"platforms":{"android":{"url":"https://example.com/a"}}}' ;;
          esac
        fi
      }
      gh() {
        if [[ "$1" == release && "$2" == download ]]; then
          local out=""
          for ((i=1; i<=$#; i++)); do
            if [[ "\${!i}" == --output ]]; then
              local next=$((i + 1))
              out="\${!next}"
            fi
          done
          printf 'pkg-%s' "$3" > "$out"
          return 0
        fi
        return 1
      }
      node() {
        if [[ "$1" == packages/nsh/scripts/build-ota-release.mjs ]]; then
          printf '%s\\n' "$YURI_NSH_OTA_PREVIOUS_PACKAGES"
          mkdir -p "$3"
          printf 'newpkg' > "$3/yuri-nsh-beta-1300.nshpkg"
          printf 'patch1' > "$3/yuri-nsh-beta-1300.nshpkg.from-1299-111111111111.nshpatch"
        else
          command node "$@"
        fi
      }
      ${build}
    `], { cwd: root, env: {
      ...process.env, RUNNER_TEMP: directory, CHANNEL: 'beta', OTA_EPOCH: '65', NSH_OTA_TARGETS: 'mobile',
      OTA_ONLY: '1', OTA_ORIGIN: 'https://example.com', RELEASE_TAG: '', YURI_NSH_OTA_NATIVE_ONLY: '0',
      GITHUB_REPOSITORY: 'yee94/yuri', YURI_NSH_RELEASE_BUILD: '1300', YURI_NSH_RELEASE_VERSION: '0.4.7-beta.13',
      MANIFEST_SECRET: 'fixture', RELEASE_SECRET: 'fixture', RELEASE_CERT: 'fixture',
    } });
    const prevLines = buildResult.stdout.trim().split('\n');
    assert.deepEqual(prevLines.map(p => path.basename(p)), ['yuri-nsh-beta-1299.nshpkg', 'yuri-nsh-beta-1298.nshpkg']);

    const uploadResult = await exec('bash', ['-c', `
      git() { printf 'deadbeef\\n'; }
      gh() {
        if [[ "$1" == release && "$2" == view ]]; then return 1; fi
        if [[ "$1" == release && "$2" == create ]]; then
          printf '%s\\n' "$@"
          return 0
        fi
      }
      ${upload}
    `], { cwd: root, env: {
      ...process.env, RUNNER_TEMP: directory, CHANNEL: 'beta', NSH_OTA_TARGETS: 'mobile',
      RELEASE_TAG: '', YURI_NSH_RELEASE_BUILD: '1300', YURI_NSH_RELEASE_VERSION: '0.4.7-beta.13',
    } });
    assert.match(uploadResult.stdout, /yuri-nsh-beta-1300\.nshpkg\n/);
    assert.match(uploadResult.stdout, /yuri-nsh-beta-1300\.nshpkg\.from-1299-111111111111\.nshpatch\n/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('NSH full release populates Android APK release metadata and generates/uploads desktop binary delta patches', async () => {
  const workflow = parseYaml(await readFile(path.join(root, '.github/workflows/nsh-ota.yml'), 'utf8'));
  const build = workflow.jobs.release.steps.find(step => step.name === 'Build signed package and manifest').run;
  const uploadDeltas = workflow.jobs.release.steps.find(step => step.name === 'Upload desktop binary delta patches to release').run;
  const directory = await mkdtemp(path.join(tmpdir(), 'nsh-full-release-deltas-'));
  const calls = path.join(directory, 'calls.log');
  try {
    await exec('bash', ['-c', `
      git() {
        if [[ "$1" == show ]]; then
          case "$2" in
            */last-build) printf '1299\\n' ;;
            FETCH_HEAD:deploy/update-service/nsh-ota/desktop/84/beta/latest.json) printf '{"version":"0.4.7-beta.11"}' ;;
          esac
        fi
      }
      gh() {
        if [[ "$1" == api ]]; then
          printf '{"tag_name":"v0.4.7-beta.12","draft":false,"assets":[]}'
          return 0
        fi
        if [[ "$1" == release && "$2" == download ]]; then
          local out=""
          for ((i=1; i<=$#; i++)); do
            if [[ "\${!i}" == --output ]]; then
              local next=$((i + 1))
              out="\${!next}"
            fi
          done
          printf 'archive-%s' "$3" > "$out"
          return 0
        fi
        return 1
      }
      node() {
        if [[ "$1" == packages/nsh/scripts/build-desktop-deltas.mjs ]]; then
          mkdir -p "$2"
          printf '{"macos-aarch64":[{"from":"0.4.7-beta.11"}]}' > "$2/deltas.json"
          printf 'binpatch' > "$2/Yuri-0.4.7-beta.12-macos-aarch64.from-0.4.7-beta.11.patch"
          printf 'deltas:%s\\n' "$YURI_NSH_DESKTOP_PREVIOUS_VERSION" >> "$CALLS"
        elif [[ "$1" == packages/nsh/scripts/build-ota-release.mjs ]]; then
          printf 'build:%s:native=%s:mobrel=%s:deskdeltas=%s\\n' "$3" "$YURI_NSH_OTA_NATIVE_ONLY" "\${YURI_NSH_MOBILE_RELEASE_ASSETS:+yes}" "\${YURI_NSH_DESKTOP_ARCHIVE_DELTAS:+yes}" >> "$CALLS"
        else
          command node "$@"
        fi
      }
      ${build}
    `], { cwd: root, env: {
      ...process.env, RUNNER_TEMP: directory, CALLS: calls, CHANNEL: 'beta', OTA_EPOCH: '65', DESKTOP_OTA_EPOCH: '85',
      NSH_OTA_TARGETS: 'both', OTA_ONLY: '0', OTA_ORIGIN: 'https://example.com', RELEASE_TAG: 'v0.4.7-beta.12',
      YURI_NSH_OTA_NATIVE_ONLY: '0', GITHUB_REPOSITORY: 'yee94/yuri', YURI_NSH_RELEASE_BUILD: '1300',
      YURI_NSH_RELEASE_VERSION: '0.4.7-beta.12', YURI_NSH_DESKTOP_OTA_SHELL_FINGERPRINT: 'fp-desktop',
      MANIFEST_SECRET: 'fixture', RELEASE_SECRET: 'fixture', RELEASE_CERT: 'fixture',
    } });
    const log = (await readFile(calls, 'utf8')).trim().split('\n');
    assert.ok(log.includes('deltas:0.4.7-beta.11'));
    assert.ok(log.some(l => l.includes('nsh-release:native=0:mobrel=yes:')));
    assert.ok(log.some(l => l.includes('nsh-installers:native=1:mobrel=yes:')));
    assert.ok(log.some(l => l.includes('nsh-desktop-release:native=0:') && l.includes('deskdeltas=yes')));
    assert.ok(log.some(l => l.includes('nsh-desktop-installers:native=1:') && l.includes('deskdeltas=yes')));

    const uploadRes = await exec('bash', ['-c', `
      gh() { printf '%s\\n' "$@"; }
      ${uploadDeltas}
    `], { cwd: root, env: { ...process.env, RUNNER_TEMP: directory, RELEASE_TAG: 'v0.4.7-beta.12' } });
    assert.match(uploadRes.stdout, /upload\nv0\.4\.7-beta\.12\n.*Yuri-0\.4\.7-beta\.12-macos-aarch64\.from-0\.4\.7-beta\.11\.patch\n--clobber/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('stable release installs pinned Bun before Vercel bundles Node functions', async () => {
  const workflow = parseYaml(await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8'));
  const steps = workflow.jobs['finalize-release'].steps;
  const deployIndex = steps.findIndex(step => step.name === 'Deploy update service to Vercel');
  const bunIndex = steps.findIndex(step => step.uses?.startsWith('oven-sh/setup-bun@'));
  assert.ok(bunIndex >= 0 && bunIndex < deployIndex, 'Vercel function bundling requires Bun on PATH');
  assert.equal(steps[bunIndex].with['bun-version'], '1.5.0');
});

test('publishing and rollout retain both majors, channels and referenced bundles', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ota-major-'));
  const channels = new Map();
  const bundles = new Map();
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/mobile/update/check') {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const response = await handleMobileUpdateCheck(new Request(`http://${req.headers.host}${req.url}`, {
          method: 'POST', body: Buffer.concat(chunks),
        }));
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(await response.text());
      } catch {
        res.writeHead(500).end();
      }
      return;
    }
    const channel = req.url.match(/^\/ota\/channels\/(beta|stable)\.json$/)?.[1];
    const bundle = req.url.match(/^\/release\/([a-f0-9]+)\.zip$/)?.[1];
    const data = channel ? channels.get(channel) : bundles.get(bundle);
    res.statusCode = data ? 200 : 404;
    res.end(data ?? 'missing');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = { ...process.env, OTA_BASE_URL: `http://127.0.0.1:${server.address().port}`, MIN_SHELL_RELEASE_VERSION: '',
    OTA_BUNDLE_BASE_URL: `http://127.0.0.1:${server.address().port}/release/` };
  let sequence = 0;
  const publish = async (version, channel = 'beta', { metadata = {}, otaOnly = false } = {}) => {
    const zip = path.join(dir, `input-${++sequence}.zip`);
    const bytes = Buffer.from(`bundle ${version}`);
    const checksum = createHash('sha256').update(bytes).digest('hex');
    await writeFile(zip, bytes);
    const desktopDir = path.join(dir, `desktop-${sequence}`);
    await mkdir(desktopDir);
    await writeFile(path.join(desktopDir, 'desktop-ota.json'), JSON.stringify({
      applicationId: 'dev.yuri.desktop', shellApiVersion: 2,
      releaseVersion: version, shellFingerprint: 'a'.repeat(64), ...metadata,
    }));
    await writeFile(path.join(desktopDir, 'index.html'), '<html>Desktop</html>');
    const desktopZip = `${desktopDir}.zip`;
    createAssetZip(desktopDir, desktopZip);
    const out = path.join(dir, `snapshot-${sequence}`);
    await exec(process.execPath, ['scripts/mobile-ota/assemble-snapshot.mjs', '--zip', zip,
      '--desktop-zip', desktopZip, '--version', version, '--channel', channel, '--checksum', checksum, '--out', out,
      ...(otaOnly ? ['--desktop-ota-only'] : [])], { cwd: root, env });
    for (const name of ['beta', 'stable']) {
      channels.set(name, await readFile(path.join(out, 'ota/channels', `${name}.json`)));
    }
    bundles.set(checksum.slice(0, 16), bytes);
    const desktopBytes = await readFile(desktopZip);
    bundles.set(createHash('sha256').update(desktopBytes).digest('hex').slice(0, 16), desktopBytes);
    for (const [id, contents] of bundles) {
      assert.deepEqual(await readFile(path.join(out, 'ota/bundles', `${id}.zip`)), contents);
    }
    return JSON.parse(channels.get(channel));
  };
  try {
    await exec(process.execPath, ['scripts/mobile-ota/rollout.mjs', '--action', 'snapshot',
      '--out', path.join(dir, 'empty-service-refresh')], { cwd: root, env });
    await publish('1.19.0', 'stable');
    assert.equal(JSON.parse(channels.get('beta')).activeBundle.releaseVersion, '1.19.0');
    const originalChannels = new Map(channels);
    for (const [name, contents] of channels) {
      const legacy = JSON.parse(contents);
      delete legacy.activeBundle.desktop.applicationId;
      delete legacy.activeBundle.desktop.minShellApiVersion;
      channels.set(name, JSON.stringify(legacy));
    }
    await assert.rejects(() => publish('1.20.0-beta.1', 'beta', { otaOnly: true }), /shell\/backend changed/);
    for (const [name, contents] of originalChannels) channels.set(name, contents);
    for (const metadata of [{ applicationId: undefined }, { applicationId: 'com.yee94.yuri' },
      { applicationId: 'dev.yuri.desktop.preview' }, { shellApiVersion: undefined }, { shellApiVersion: 1 }]) {
      await assert.rejects(() => publish('1.20.0-beta.1', 'beta', { metadata }), /dev.yuri.desktop native identity and shellApiVersion 2/);
    }
    await assert.rejects(() => publish('1.20.0-beta.1', 'beta', {
      metadata: { shellFingerprint: 'b'.repeat(64) }, otaOnly: true,
    }), /shell\/backend changed/);
    const one = await publish('1.20.0-beta.1');
    assert.equal(one.activeBundle.applicationId, 'com.yee94.yuri');
    assert.equal(one.activeBundle.minShellApiVersion, 2);
    assert.equal(one.activeBundle.desktop.applicationId, 'dev.yuri.desktop');
    assert.equal(one.activeBundle.desktop.minShellApiVersion, 2);
    const two = await publish('2.0.0-beta.24');
    assert.deepEqual(selectOtaMajor(two, 1), one);
    const oneAgain = await publish('1.20.0-beta.2');
    assert.equal(oneAgain.activeBundle.releaseVersion, '1.20.0-beta.2');
    assert.deepEqual(selectOtaMajor(oneAgain, 2), selectOtaMajor(two, 2));
    assert.equal(oneAgain.rollbackBundleIds[0], one.activeBundle.bundleId);
    await exec(process.execPath, ['scripts/mobile-ota/verify-detectability.mjs',
      '--channel', 'beta', '--version', '2.0.0-beta.24', '--base', env.OTA_BASE_URL], { cwd: root, env, timeout: 10_000 });
    const out = path.join(dir, 'paused');
    await exec(process.execPath, ['scripts/mobile-ota/rollout.mjs', '--action', 'pause', '--major', '2', '--out', out], { cwd: root, env });
    const paused = JSON.parse(await readFile(path.join(out, 'ota/channels/beta.json'), 'utf8'));
    assert.equal(selectOtaMajor(paused, 2).activeBundle.rolloutPercent, 0);
    assert.deepEqual(selectOtaMajor(paused, 1), selectOtaMajor(oneAgain, 1));
    for (const id of bundles.keys()) await readFile(path.join(out, 'ota/bundles', `${id}.zip`));
    const snapshotOut = path.join(dir, 'service-refresh');
    await exec(process.execPath, ['scripts/mobile-ota/rollout.mjs', '--action', 'snapshot', '--out', snapshotOut], { cwd: root, env });
    for (const [channel, contents] of channels) {
      assert.deepEqual(JSON.parse(await readFile(path.join(snapshotOut, 'ota/channels', `${channel}.json`), 'utf8')), JSON.parse(contents));
    }
    for (const [id, contents] of bundles) {
      assert.deepEqual(await readFile(path.join(snapshotOut, 'ota/bundles', `${id}.zip`)), contents);
    }
    const missingDesktop = one.activeBundle.desktop.bundleId;
    const missingDesktopBytes = bundles.get(missingDesktop);
    bundles.delete(missingDesktop);
    await assert.rejects(() => exec(process.execPath, ['scripts/mobile-ota/rollout.mjs', '--action', 'snapshot',
      '--out', path.join(dir, 'missing-bundle')], { cwd: root, env }), /Failed to download bundle.*HTTP 404/);
    bundles.set(missingDesktop, missingDesktopBytes);
    const rollbackOut = path.join(dir, 'rollback');
    await exec(process.execPath, ['scripts/mobile-ota/rollout.mjs', '--action', 'rollback', '--major', '1', '--out', rollbackOut], { cwd: root, env });
    const rolledBack = selectOtaMajor(JSON.parse(await readFile(path.join(rollbackOut, 'ota/channels/beta.json'), 'utf8')), 1);
    assert.equal(rolledBack.activeBundle.releaseVersion, one.activeBundle.releaseVersion);
    assert.deepEqual(rolledBack.activeBundle.desktop, one.activeBundle.desktop);
    assert.equal(rolledBack.activeBundle.checksum, one.activeBundle.checksum);
    for (const id of bundles.keys()) await readFile(path.join(rollbackOut, 'ota/bundles', `${id}.zip`));
    const stable = await publish('1.20.0', 'stable');
    const promoted = JSON.parse(channels.get('beta'));
    assert.equal(promoted.channel, 'beta');
    assert.deepEqual(promoted.activeBundle, stable.activeBundle);
    assert.equal(promoted.generation, oneAgain.generation + 1);
    assert.deepEqual(promoted.rollbackBundleIds, [oneAgain.activeBundle.bundleId, one.activeBundle.bundleId]);
    assert.deepEqual(promoted.rollbackBundles[oneAgain.activeBundle.bundleId], oneAgain.activeBundle);
    assert.deepEqual(selectOtaMajor(promoted, 2), selectOtaMajor(two, 2));
    for (const channel of ['beta', 'stable']) {
      await exec(process.execPath, ['scripts/mobile-ota/verify-detectability.mjs',
        '--channel', channel, '--version', '1.20.0', '--base', env.OTA_BASE_URL], { cwd: root, env, timeout: 10_000 });
    }
    const nativeTargets = { android: { version: '1.20.0', build: 30, installUrl: 'https://example.com/download' } };
    const finalized = promoteStableToBeta({ ...stable, nativeTargets }, promoted);
    assert.deepEqual(finalized.nativeTargets, nativeTargets);
    assert.equal(finalized.generation, promoted.generation);
    assert.deepEqual(finalized.rollbackBundles, promoted.rollbackBundles);
    const newerBeta = structuredClone(promoted);
    newerBeta.activeBundle.releaseVersion = '1.21.0-beta.1';
    assert.deepEqual(promoteStableToBeta(stable, newerBeta), newerBeta);
    assert.throws(() => promoteStableToBeta(one, promoted), /active stable release/);
    await assert.rejects(() => publish('1.19.0-beta.1'), /older than active/);
    const corrupt = JSON.parse(channels.get('beta'));
    corrupt.majorReleases['2'].activeBundle.releaseVersion = '3.0.0';
    channels.set('beta', JSON.stringify(corrupt));
    await assert.rejects(() => publish('1.20.1-beta.1'), /manifest invalid/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('full release fails fast in create-release when NSH shell fingerprint mismatches repository variables', async () => {
  const workflow = parseYaml(await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8'));
  const steps = workflow.jobs['create-release'].steps;
  const checkIndex = steps.findIndex(step => step.name === 'Validate NSH OTA shell fingerprint');
  const createIndex = steps.findIndex(step => step.name === 'Create GitHub Release');
  assert.ok(checkIndex >= 0 && checkIndex < createIndex, 'shell fingerprint gate must run before creating a release or building installers');

  const step = steps[checkIndex];
  assert.match(step.if, /!inputs\.dry_run && !inputs\.skip_ota/);
  assert.match(step.if, /nsh_android_required/);
  assert.match(step.env.OTA_EPOCH, /vars\.YURI_NSH_OTA_BETA_EPOCH/);
  assert.match(step.env.OTA_EPOCH, /vars\.YURI_NSH_OTA_EPOCH/);
  assert.match(step.env.EXPECTED_FINGERPRINT, /vars\.YURI_NSH_OTA_BETA_SHELL_FINGERPRINT/);
  assert.match(step.env.EXPECTED_FINGERPRINT, /vars\.YURI_NSH_OTA_SHELL_FINGERPRINT/);

  const actual = (await exec(process.execPath, ['packages/nsh/scripts/ota-shell-fingerprint.mjs'], { cwd: root })).stdout.trim();
  const runCheck = (env) => exec('bash', ['-c', step.run], { cwd: root, env: { ...process.env, ...env } });

  const ok = await runCheck({
    CHANNEL: 'beta',
    OTA_EPOCH: '12',
    EXPECTED_FINGERPRINT: actual,
    USE_BETA_VARS: 'true',
  });
  assert.match(ok.stdout, new RegExp(`verified for channel 'beta' \\(epoch 12\\): ${actual}`));

  await assert.rejects(
    () => runCheck({
      CHANNEL: 'beta',
      OTA_EPOCH: '11',
      EXPECTED_FINGERPRINT: '0'.repeat(64),
      USE_BETA_VARS: 'true',
    }),
    (error) => {
      assert.match(error.stderr, /YURI_NSH_OTA_BETA_PREVIOUS_EPOCH --body 11/);
      assert.match(error.stderr, /YURI_NSH_OTA_BETA_EPOCH --body 12/);
      assert.match(error.stderr, new RegExp(`YURI_NSH_OTA_BETA_SHELL_FINGERPRINT --body ${actual}`));
      return true;
    },
  );

  await assert.rejects(
    () => runCheck({
      CHANNEL: 'stable',
      OTA_EPOCH: '1',
      EXPECTED_FINGERPRINT: '0'.repeat(64),
      USE_BETA_VARS: 'false',
    }),
    (error) => {
      assert.match(error.stderr, /YURI_NSH_OTA_PREVIOUS_EPOCH --body 1/);
      assert.match(error.stderr, /YURI_NSH_OTA_EPOCH --body 2/);
      assert.match(error.stderr, new RegExp(`YURI_NSH_OTA_SHELL_FINGERPRINT --body ${actual}`));
      return true;
    },
  );

  await assert.rejects(
    () => runCheck({
      CHANNEL: 'beta',
      OTA_EPOCH: '',
      EXPECTED_FINGERPRINT: actual,
      USE_BETA_VARS: 'true',
    }),
    /Invalid NSH OTA epoch/,
  );
});
