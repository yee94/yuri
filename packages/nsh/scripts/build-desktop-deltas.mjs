#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNshRevision, resolveNshExecutable } from './nsh-toolchain.mjs';

const TARGETS = [
  { platform: 'macos-aarch64', releaseName: version => `Yuri-${version}-mac-arm64.tar.gz`, canonicalName: version => `Yuri-${version}-macos-aarch64.tar.gz` },
  { platform: 'windows-x86_64', releaseName: version => `Yuri-${version}-win-x64.zip`, canonicalName: version => `Yuri-${version}-windows-x86_64.zip` },
];

const exists = file => access(file).then(() => true, () => false);

/**
 * Generates NSH 0.11+ desktop binary delta patches (`*.patch`) between a previous desktop release
 * and the current release using `nsh update-manifest --previous`. Outputs `*.patch` files and
 * `deltas.json` (`{ [platform]: Delta[] }`) in `outputDir`.
 */
export async function buildDesktopArchiveDeltas({
  version,
  previousVersion,
  baseUrl,
  currentDir,
  previousDir,
  manifestSecretFile,
  manifestPublicKey,
  outputDir,
  appId = 'com.yee94.yuri.nsh',
  appName = 'Yuri',
  nshBin,
}) {
  if (!version || !previousVersion || version === previousVersion) {
    await mkdir(outputDir, { recursive: true });
    await writeFile(path.join(outputDir, 'deltas.json'), JSON.stringify({}, null, 2));
    return {};
  }
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
    throw new Error(`Invalid desktop delta base URL: ${baseUrl}`);
  }
  const normalizedBase = base.href.replace(/\/$/, '');
  const nsh = nshBin || await resolveNshExecutable();
  assertNshRevision(nsh);

  const work = await mkdtemp(path.join(os.tmpdir(), 'yuri-desktop-deltas-'));
  try {
    const stageCurrent = path.join(work, 'current');
    const stagePrevious = path.join(work, 'previous');
    const project = path.join(work, 'project');
    const manifestDir = path.join(work, 'manifest');
    await Promise.all([mkdir(stageCurrent), mkdir(stagePrevious), mkdir(project), mkdir(manifestDir), mkdir(outputDir, { recursive: true })]);

    const currentArchives = [];
    const previousArchives = [];
    for (const target of TARGETS) {
      const curSrc = path.join(currentDir, target.releaseName(version));
      const prevSrc = path.join(previousDir, target.releaseName(previousVersion));
      if (!(await exists(curSrc)) || !(await exists(prevSrc))) continue;
      const curLink = path.join(stageCurrent, target.canonicalName(version));
      const prevLink = path.join(stagePrevious, target.canonicalName(previousVersion));
      await symlink(path.resolve(curSrc), curLink);
      await symlink(path.resolve(prevSrc), prevLink);
      currentArchives.push(curLink);
      previousArchives.push(prevLink);
    }

    if (currentArchives.length === 0) {
      await writeFile(path.join(outputDir, 'deltas.json'), JSON.stringify({}, null, 2));
      return {};
    }

    await writeFile(path.join(project, 'nsh.json'), JSON.stringify({
      id: appId,
      name: appName,
      version,
      build: 1,
      updater: { url: `${normalizedBase}/latest.json`, publicKey: manifestPublicKey },
    }));
    await writeFile(path.join(project, 'App.tsx'), '');

    const args = [
      'update-manifest',
      '--entry', project,
      '--key', path.resolve(manifestSecretFile),
      '--base-url', normalizedBase,
      '--out', manifestDir,
      ...currentArchives,
      ...previousArchives.flatMap(file => ['--previous', file]),
    ];
    execFileSync(nsh, args, { stdio: 'inherit' });

    const generated = JSON.parse(await readFile(path.join(manifestDir, 'latest.json'), 'utf8'));
    const deltasByPlatform = {};
    for (const name of await readdir(manifestDir)) {
      if (!name.endsWith('.patch')) continue;
      const dst = path.join(outputDir, name);
      await rm(dst, { force: true });
      await rename(path.join(manifestDir, name), dst);
    }

    for (const target of TARGETS) {
      const list = generated.platforms?.[target.platform]?.deltas;
      if (!Array.isArray(list) || list.length === 0) continue;
      const verified = [];
      for (const delta of list) {
        const expectedPrefix = `${normalizedBase}/`;
        if (!delta?.url?.startsWith(expectedPrefix)) {
          throw new Error(`Unexpected desktop delta URL: ${delta?.url}`);
        }
        const patchName = delta.url.slice(expectedPrefix.length);
        const bytes = await readFile(path.join(outputDir, patchName));
        if (bytes.length !== delta.size || createHash('sha256').update(bytes).digest('hex') !== delta.sha256) {
          throw new Error(`Desktop delta patch integrity mismatch: ${patchName}`);
        }
        verified.push(delta);
      }
      if (verified.length > 0) deltasByPlatform[target.platform] = verified;
    }

    await writeFile(path.join(outputDir, 'deltas.json'), JSON.stringify(deltasByPlatform, null, 2));
    return deltasByPlatform;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [outputDir] = process.argv.slice(2);
  if (!outputDir) throw new Error('Usage: node build-desktop-deltas.mjs <output-dir>');
  await buildDesktopArchiveDeltas({
    version: process.env.YURI_NSH_RELEASE_VERSION,
    previousVersion: process.env.YURI_NSH_DESKTOP_PREVIOUS_VERSION,
    baseUrl: process.env.YURI_NSH_DESKTOP_DELTA_BASE_URL,
    currentDir: process.env.YURI_NSH_DESKTOP_CURRENT_DIR,
    previousDir: process.env.YURI_NSH_DESKTOP_PREVIOUS_DIR,
    manifestSecretFile: process.env.YURI_NSH_OTA_MANIFEST_SECRET_FILE,
    manifestPublicKey: process.env.YURI_NSH_OTA_MANIFEST_KEY,
    outputDir: path.resolve(outputDir),
  });
}
