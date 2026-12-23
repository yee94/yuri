import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readOtaConfig } from './ota-config.mjs';
import { compactOtaI18n } from './compact-ota-i18n.mjs';
import { desktopOtaShellFingerprint, readDesktopOtaConfig, signUpdaterManifest } from './desktop-ota-config.mjs';
import { desktopUpdatePlatforms } from './desktop-update-assets.mjs';
import { mobileAndroidApkPlatforms } from './mobile-update-assets.mjs';
import { assertNshRevision, nshVersion, resolveNshExecutable } from './nsh-toolchain.mjs';
import { otaShellFingerprint } from './ota-shell-fingerprint.mjs';
import { stageNativeApplication } from './stage-native-application.mjs';

const rawArgs = process.argv.slice(2);
const positional = [];
const previousPackages = (process.env.YURI_NSH_OTA_PREVIOUS_PACKAGES || '')
  .split(/\r?\n/)
  .map(value => value.trim())
  .filter(Boolean);
let target = process.env.YURI_NSH_OTA_TARGET || 'mobile';
for (let i = 0; i < rawArgs.length; i += 1) {
  if (rawArgs[i] === '--target') {
    target = rawArgs[++i] || '';
  } else if (rawArgs[i].startsWith('--target=')) {
    target = rawArgs[i].slice('--target='.length);
  } else if (rawArgs[i] === '--previous-package') {
    const prev = rawArgs[++i] || '';
    if (prev) previousPackages.push(prev);
  } else if (rawArgs[i].startsWith('--previous-package=')) {
    const prev = rawArgs[i].slice('--previous-package='.length);
    if (prev) previousPackages.push(prev);
  } else {
    positional.push(rawArgs[i]);
  }
}

const [channel, directory] = positional;
if (!['stable', 'beta'].includes(channel) || !directory || !['mobile', 'desktop'].includes(target)) {
  throw new Error('Usage: node build-ota-release.mjs stable|beta <output directory> [--target mobile|desktop]');
}
const isDesktop = target === 'desktop';
const output = path.resolve(directory);
const release = isDesktop ? await readDesktopOtaConfig() : await readOtaConfig();
const installerVersion = process.env.YURI_NSH_OTA_INSTALLER_VERSION || release.version;
const notes = process.env.YURI_NSH_OTA_NOTES;
const artifactBase = new URL(process.env.YURI_NSH_OTA_ARTIFACT_BASE);
if (!release.updater || new URL('../bundles/', release.updater.url).href !== `${artifactBase.href.replace(/\/$/, '')}/`) {
  throw new Error('The NSH manifest source and HTTPS artifact base must be configured');
}
const manifestOnly = process.env.YURI_NSH_OTA_NATIVE_ONLY === '1';
const actualFingerprint = isDesktop ? await desktopOtaShellFingerprint() : await otaShellFingerprint();
if ((!manifestOnly && actualFingerprint !== process.env.YURI_NSH_OTA_SHELL_FINGERPRINT) || (channel === 'stable' && release.version.includes('-'))) {
  throw new Error(`NSH ${target} OTA requires a compatible released shell and a stable version on the stable channel`);
}
const nsh = await resolveNshExecutable();
assertNshRevision(nsh);

function validateHttpsUrl(raw, label) {
  const link = new URL(raw);
  if (link.protocol !== 'https:' || link.username || link.password) throw new Error(`Invalid ${label} install URL`);
  return link.href;
}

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
    const artifactName = isDesktop
      ? `yuri-nsh-desktop-${channel}-${release.build}.nshpkg`
      : `yuri-nsh-${channel}-${release.build}.nshpkg`;
    const artifact = path.join(output, artifactName);
    if (process.env.YURI_NSH_OTA_EXISTING_PACKAGE) {
      await copyFile(process.env.YURI_NSH_OTA_EXISTING_PACKAGE, artifact);
    } else {
      const entry = isDesktop ? 'packages/nsh/DesktopApp.tsx' : 'packages/nsh/MobileApp.tsx';
      const prepared = process.env.YURI_OTA_STAGE;
      const stage = prepared
        ? { cwd: path.join(prepared, target, 'project'), entry: 'App.tsx' }
        : await stageNativeApplication({ root: process.env.YURI_OTA_COLLECT ? path.join(process.env.YURI_OTA_COLLECT, target) : path.join(work, 'source'), entry });
      const scopedConfig = JSON.parse(await readFile(path.join(stage.cwd, 'nsh.json'), 'utf8'));
      await writeFile(path.join(stage.cwd, 'nsh.json'), JSON.stringify({ ...scopedConfig, version: release.version, build: release.build }));
      await compactOtaI18n(stage.cwd);
      const publishArgs = [
        'publish', stage.entry,
        '--key', path.resolve(process.env.YURI_NSH_OTA_RELEASE_SECRET_FILE),
        '--cert', path.resolve(process.env.YURI_NSH_OTA_RELEASE_CERT_FILE),
        '--min-runtime', nshVersion,
        '--source-map', 'none',
        ...(isDesktop ? ['--strip-debug'] : []),
        '--out', artifact,
      ];
      execFileSync(nsh, publishArgs, { cwd: stage.cwd, stdio: 'inherit' });
    }
    manifestArgs.push('--package', artifact);
    for (const previousPackage of previousPackages) {
      manifestArgs.push('--previous-package', path.resolve(previousPackage));
    }
  }

  const manifestDir = path.join(output, 'manifest');
  const manifestPath = path.join(manifestDir, 'latest.json');
  const signaturePath = path.join(manifestDir, 'latest.json.sig');

  const moveGeneratedPatches = async () => {
    const entries = await readdir(manifestDir);
    for (const name of entries) {
      if (!name.endsWith('.nshpatch')) continue;
      const src = path.join(manifestDir, name);
      const dst = path.join(output, name);
      await rm(dst, { force: true });
      await rename(src, dst);
    }
  };

  if (isDesktop) {
    const readJson = async file => file ? JSON.parse(await readFile(path.resolve(file), 'utf8')) : undefined;
    const desktopRelease = await readJson(process.env.YURI_NSH_DESKTOP_RELEASE_ASSETS);
    if (manifestOnly && !desktopRelease) throw new Error('A native desktop release requires published update archives');
    const desktopPlatforms = desktopUpdatePlatforms(installerVersion, {
      release: desktopRelease,
      previous: await readJson(process.env.YURI_NSH_DESKTOP_PREVIOUS_MANIFEST),
      deltas: await readJson(process.env.YURI_NSH_DESKTOP_ARCHIVE_DELTAS),
    });
    let manifest;
    if (!manifestOnly) {
      if (notes) manifestArgs.push('--notes', path.resolve(notes));
      execFileSync(nsh, ['update-manifest', '--entry', project, '--key', path.resolve(process.env.YURI_NSH_OTA_MANIFEST_SECRET_FILE),
        '--base-url', artifactBase.href.replace(/\/$/, ''), '--out', manifestDir, ...manifestArgs], { stdio: 'inherit' });
      await moveGeneratedPatches();
      manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      manifest.platforms = { ...(manifest.platforms ?? {}), ...desktopPlatforms };
    } else {
      const notesText = notes ? (await readFile(path.resolve(notes), 'utf8')).trim() : undefined;
      manifest = {
        id: release.app.id,
        version: installerVersion,
        ...(notesText ? { notes: notesText } : {}),
        platforms: desktopPlatforms,
      };
    }
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
    const secret = await readFile(path.resolve(process.env.YURI_NSH_OTA_MANIFEST_SECRET_FILE), 'utf8');
    const signature = signUpdaterManifest(secret, manifestBytes, release.updater.publicKey);
    await writeFile(manifestPath, manifestBytes);
    await writeFile(signaturePath, signature);
  } else {
    const readJson = async file => file ? JSON.parse(await readFile(path.resolve(file), 'utf8')) : undefined;
    const androidApkPlatforms = mobileAndroidApkPlatforms(installerVersion, {
      release: await readJson(process.env.YURI_NSH_MOBILE_RELEASE_ASSETS),
      previous: await readJson(process.env.YURI_NSH_MOBILE_PREVIOUS_MANIFEST),
    });
    for (const platform of ['ios', 'android']) {
      const url = process.env[`YURI_NSH_${platform.toUpperCase()}_INSTALL_URL`];
      if (url) {
        manifestArgs.push('--link', `${platform}=${validateHttpsUrl(url, platform)}`);
      }
    }
    if (manifestOnly && manifestArgs.length === 0) throw new Error('A native release must have an install target');
    if (notes) manifestArgs.push('--notes', path.resolve(notes));
    execFileSync(nsh, ['update-manifest', '--entry', project, '--key', path.resolve(process.env.YURI_NSH_OTA_MANIFEST_SECRET_FILE),
      '--base-url', artifactBase.href.replace(/\/$/, ''), '--out', manifestDir, ...manifestArgs], { stdio: 'inherit' });
    await moveGeneratedPatches();
    if (Object.keys(androidApkPlatforms).length > 0) {
      const updated = JSON.parse(await readFile(manifestPath, 'utf8'));
      updated.platforms = { ...(updated.platforms ?? {}), ...androidApkPlatforms };
      const manifestBytes = Buffer.from(JSON.stringify(updated, null, 2));
      const secret = await readFile(path.resolve(process.env.YURI_NSH_OTA_MANIFEST_SECRET_FILE), 'utf8');
      const signature = signUpdaterManifest(secret, manifestBytes, release.updater.publicKey);
      await writeFile(manifestPath, manifestBytes);
      await writeFile(signaturePath, signature);
    }
  }

  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.version !== installerVersion) throw new Error('NSH manifest does not match the installer version');
  if (!manifestOnly && (manifest.package?.build !== release.build || manifest.package?.version !== release.version || manifest.package.size >= 24 * 1024 * 1024)) {
    throw new Error('NSH manifest package does not match this release or exceeds the distribution size limit');
  }
  if (!manifestOnly && Array.isArray(manifest.package?.deltas)) {
    const baseHref = `${artifactBase.href.replace(/\/$/, '')}/`;
    const packageName = isDesktop
      ? `yuri-nsh-desktop-${channel}-${release.build}.nshpkg`
      : `yuri-nsh-${channel}-${release.build}.nshpkg`;
    for (const delta of manifest.package.deltas) {
      if (!delta?.url?.startsWith(baseHref)) throw new Error('NSH delta patch URL must use the configured artifact base');
      const patchName = delta.url.slice(baseHref.length);
      if (!patchName.startsWith(`${packageName}.from-`) || !/\.from-[1-9]\d*-[a-f0-9]{12}\.nshpatch$/.test(patchName)) {
        throw new Error(`Unexpected NSH delta patch name: ${patchName}`);
      }
      if (!/^[a-f0-9]{64}$/.test(delta.sha256) || !/^[a-f0-9]{64}$/.test(delta.base) || !/^[a-f0-9]{64}$/.test(delta.result)
        || !Number.isSafeInteger(delta.size) || delta.size < 1 || delta.size >= 24 * 1024 * 1024) {
        throw new Error(`Invalid NSH delta metadata for ${patchName}`);
      }
      const patchBytes = await readFile(path.join(output, patchName));
      if (patchBytes.length !== delta.size || createHash('sha256').update(patchBytes).digest('hex') !== delta.sha256) {
        throw new Error(`NSH delta patch integrity mismatch for ${patchName}`);
      }
    }
  }
} finally {
  await rm(work, { recursive: true, force: true });
}
