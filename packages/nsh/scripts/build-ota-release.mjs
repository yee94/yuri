import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readOtaConfig } from './ota-config.mjs';
import { assertNshRevision, nshVersion, resolveNshExecutable } from './nsh-toolchain.mjs';
import { otaShellFingerprint } from './ota-shell-fingerprint.mjs';
import { stageNativeApplication } from './stage-native-application.mjs';

const [channel, directory] = process.argv.slice(2);
if (!['stable', 'beta'].includes(channel) || !directory) throw new Error('Usage: node build-ota-release.mjs stable|beta <output directory>');
const output = path.resolve(directory);
const release = await readOtaConfig();
const installerVersion = process.env.YURI_NSH_OTA_INSTALLER_VERSION || release.version;
const notes = process.env.YURI_NSH_OTA_NOTES;
const artifactBase = new URL(process.env.YURI_NSH_OTA_ARTIFACT_BASE);
if (!release.updater || new URL('../bundles/', release.updater.url).href !== `${artifactBase.href.replace(/\/$/, '')}/`) {
  throw new Error('The NSH manifest source and HTTPS artifact base must be configured');
}
const manifestOnly = process.env.YURI_NSH_OTA_NATIVE_ONLY === '1';
if ((!manifestOnly && (await otaShellFingerprint()) !== process.env.YURI_NSH_OTA_SHELL_FINGERPRINT) || (channel === 'stable' && release.version.includes('-'))) {
  throw new Error('NSH OTA requires a compatible released shell and a stable version on the stable channel');
}
const nsh = await resolveNshExecutable();
assertNshRevision(nsh);
const work = await mkdtemp(path.join(os.tmpdir(), 'yuri-nsh-ota-'));
try {
  await mkdir(path.join(output, 'manifest'), { recursive: true });
  const manifestArgs = [];
  const project = path.join(work, 'manifest-source');
  await mkdir(project);
  const config = { ...release.app, version: installerVersion, build: release.build, updater: release.updater };
  await writeFile(path.join(project, 'nsh.json'), JSON.stringify(config));
  await writeFile(path.join(project, 'App.tsx'), '');
  if (!manifestOnly) {
    const artifact = path.join(output, `yuri-nsh-${channel}-${release.build}.nshpkg`);
    if (process.env.YURI_NSH_OTA_EXISTING_PACKAGE) {
      await copyFile(process.env.YURI_NSH_OTA_EXISTING_PACKAGE, artifact);
    } else {
      const stage = await stageNativeApplication({ root: path.join(work, 'source'), entry: 'packages/nsh/MobileApp.tsx' });
      const scopedConfig = JSON.parse(await readFile(path.join(stage.cwd, 'nsh.json'), 'utf8'));
      await writeFile(path.join(stage.cwd, 'nsh.json'), JSON.stringify({ ...scopedConfig, version: release.version, build: release.build }));
      execFileSync(nsh, ['publish', stage.entry, '--key', path.resolve(process.env.YURI_NSH_OTA_RELEASE_SECRET_FILE), '--cert',
        path.resolve(process.env.YURI_NSH_OTA_RELEASE_CERT_FILE), '--min-runtime', nshVersion, '--source-map', 'none', '--out', artifact], { cwd: stage.cwd, stdio: 'inherit' });
    }
    manifestArgs.push('--package', artifact);
  }
  for (const platform of ['ios', 'android']) {
    const url = process.env[`YURI_NSH_${platform.toUpperCase()}_INSTALL_URL`];
    if (url) {
      const link = new URL(url);
      if (link.protocol !== 'https:' || link.username || link.password) throw new Error(`Invalid ${platform} install URL`);
      manifestArgs.push('--link', `${platform}=${link.href}`);
    }
  }
  if (manifestOnly && manifestArgs.length === 0) throw new Error('A native release must have an install target');
  if (notes) manifestArgs.push('--notes', path.resolve(notes));
  execFileSync(nsh, ['update-manifest', '--entry', project, '--key', path.resolve(process.env.YURI_NSH_OTA_MANIFEST_SECRET_FILE),
    '--base-url', artifactBase.href.replace(/\/$/, ''), '--out', path.join(output, 'manifest'), ...manifestArgs], { stdio: 'inherit' });
  const manifest = JSON.parse(await readFile(path.join(output, 'manifest/latest.json'), 'utf8'));
  if (manifest.version !== installerVersion) throw new Error('NSH manifest does not match the installer version');
  if (!manifestOnly && (manifest.package?.build !== release.build || manifest.package?.version !== release.version || manifest.package.size >= 24 * 1024 * 1024)) {
    throw new Error('NSH manifest package does not match this release or exceeds the distribution size limit');
  }
} finally {
  await rm(work, { recursive: true, force: true });
}
