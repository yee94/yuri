import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  installPinnedOpenCode2Cli,
  createOpenCodeUpdateDiscovery,
  isOpenCode2VersionAtLeast,
} from '../../dist-gateway/cli-support.mjs';
import {
  SWARM_SDKS_MANIFEST_REL_PATH,
  verifyStagedSwarmSdks,
} from '../swarm-sdks.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '../..');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} exited with ${result.status}`);
}

async function installedDependency(name, from) {
  for (let directory = from; ; directory = path.dirname(directory)) {
    const candidate = path.join(directory, 'node_modules', name);
    try { return await fs.realpath(candidate); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (path.dirname(directory) === directory) return null;
  }
}

const runtimeFile = file => !/\.(?:[cm]?js\.map|d\.[cm]?ts(?:\.map)?)$/.test(file);

// Preserve the installed, lockfile-resolved dependency graph, including duplicate
// versions, optional native packages, runtime assets and worker entrypoints.
export async function copyProductionDependencies(source, destination, options = {}) {
  const flat = options.flat ?? process.platform === 'win32';
  const include = (root, file) => file === root || ((!options.runtimeOnly || runtimeFile(file))
    && !path.relative(root, file).split(path.sep).includes('node_modules'));
  if (flat) {
    const hoisted = new Map();
    async function copyFlat(name, from, into, optional, ancestors) {
      const resolved = await installedDependency(name, from);
      if (!resolved) {
        if (optional) return;
        throw new Error(`Missing production dependency ${name} of ${from}`);
      }
      if (ancestors.has(resolved)) return;
      const pkg = JSON.parse(await fs.readFile(path.join(resolved, 'package.json'), 'utf8'));
      let target;
      if (!hoisted.has(name)) {
        hoisted.set(name, resolved);
        target = path.join(destination, 'node_modules', name);
      } else if (hoisted.get(name) === resolved) {
        return;
      } else {
        target = path.join(into, 'node_modules', name);
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.cp(resolved, target, {
        recursive: true,
        verbatimSymlinks: true,
        filter: file => include(resolved, file),
      });
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(resolved);
      await walkDeps(pkg, resolved, target, nextAncestors);
    }
    async function walkDeps(pkg, from, into, ancestors) {
      const names = { ...pkg.peerDependencies, ...pkg.dependencies, ...pkg.optionalDependencies };
      for (const name of Object.keys(names).sort()) {
        const optional = Object.hasOwn(pkg.optionalDependencies ?? {}, name)
          || (!Object.hasOwn(pkg.dependencies ?? {}, name) && pkg.peerDependenciesMeta?.[name]?.optional === true);
        await copyFlat(name, from, into, optional, ancestors);
      }
    }
    const pkg = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8'));
    await walkDeps(pkg, source, destination, new Set());
    return;
  }

  const copies = new Map();
  async function linkDependency(name, from, into, optional) {
    const resolved = await installedDependency(name, from);
    if (!resolved) {
      if (optional) return;
      throw new Error(`Missing production dependency ${name} of ${from}`);
    }
    let target = copies.get(resolved);
    if (!target) {
      const pkg = JSON.parse(await fs.readFile(path.join(resolved, 'package.json'), 'utf8'));
      target = path.join(destination, 'node_modules/.yuri-packages', String(copies.size), 'node_modules', pkg.name);
      copies.set(resolved, target);
      await fs.cp(resolved, target, {
        recursive: true, verbatimSymlinks: true,
        filter: file => include(resolved, file),
      });
      await dependencies(pkg, resolved, target);
    }
    const link = path.join(into, 'node_modules', name);
    await fs.mkdir(path.dirname(link), { recursive: true });
    if (process.platform === 'win32') {
      await fs.symlink(target, link, 'junction');
    } else {
      await fs.symlink(path.relative(path.dirname(link), target), link);
    }
  }
  async function dependencies(pkg, from, into) {
    const names = { ...pkg.peerDependencies, ...pkg.dependencies, ...pkg.optionalDependencies };
    for (const name of Object.keys(names).sort()) {
      const optional = Object.hasOwn(pkg.optionalDependencies ?? {}, name)
        || (!Object.hasOwn(pkg.dependencies ?? {}, name) && pkg.peerDependenciesMeta?.[name]?.optional === true);
      await linkDependency(name, from, into, optional);
    }
  }
  const pkg = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8'));
  await dependencies(pkg, source, destination);
}

export async function assertContainedSymlinks(root) {
  root = await fs.realpath(root);
  async function visit(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const link = await fs.readlink(file);
        const resolved = await fs.realpath(file);
        const relative = path.relative(root, resolved);
        if (path.isAbsolute(link) || relative.startsWith(`..${path.sep}`) || relative === '..') {
          throw new Error(`Non-portable symlink: ${path.relative(root, file)}`);
        }
      } else if (entry.isDirectory()) await visit(file);
    }
  }
  await visit(root);
}

/**
 * Stages `@yuriai/web` package `files` into a single-platform portable `lib/` directory.
 * - Preserves all Swarm SDK bundles (`vendor/tandem/network.mjs`, `vendor/folio/replication.mjs`,
 *   optional `vendor/tandem/profile.json`) and target-platform native libraries (`native/<platform>-<arch>/`).
 * - When the source `dist-gateway` was built with `--all-targets` (e.g. universal npm prepack),
 *   prunes other platforms' native directories and rewrites `vendor/swarm-sdks.manifest.json`
 *   for the single portable target to keep portable archive size lean.
 * - Runs `verifyStagedSwarmSdks` when a Swarm SDK manifest is present so portable staging never silently drops SDKs.
 */
export async function stageWebFilesForPortable({
  webRoot: srcWebRoot = webRoot,
  destLibDir,
  targetPlatform = process.platform,
  targetArch = process.arch,
}) {
  const targetKey = `${targetPlatform}-${targetArch}`;
  const pkg = JSON.parse(await fs.readFile(path.join(srcWebRoot, 'package.json'), 'utf8'));

  for (const file of pkg.files) {
    const srcRoot = path.join(srcWebRoot, file);
    const dstRoot = path.join(destLibDir, file);
    await fs.cp(srcRoot, dstRoot, {
      recursive: true,
      filter: (source) => {
        const relFromWeb = path.relative(srcWebRoot, source).split(path.sep).join('/');
        if (!runtimeFile(relFromWeb)) return false;
        if (/\.(?:test|spec)\./.test(relFromWeb)) return false;
        // Keep only the single target platform under dist-gateway/native/<platform>-<arch>
        if (relFromWeb.startsWith('dist-gateway/native/')) {
          const rest = relFromWeb.slice('dist-gateway/native/'.length);
          const platformDir = rest.split('/')[0];
          if (platformDir && platformDir !== targetKey) {
            return false;
          }
        }
        return true;
      },
    });
  }

  const stagedDistDir = path.join(destLibDir, 'dist-gateway');
  const manifestPath = path.join(stagedDistDir, SWARM_SDKS_MANIFEST_REL_PATH);
  let hasManifest = false;
  try {
    const st = await fs.stat(manifestPath);
    hasManifest = st.isFile();
  } catch {
    hasManifest = false;
  }

  if (hasManifest) {
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    if (manifest?.target === 'multi') {
      if (!Array.isArray(manifest.targets) || !manifest.targets.includes(targetKey)) {
        throw new Error(
          `[portable] Multi-target dist-gateway is missing required Swarm SDK native libraries for ${targetKey}`,
        );
      }
      const singleSdks = {};
      for (const sdkId of ['tandem', 'folio']) {
        const entry = manifest.sdks?.[sdkId];
        const targetNative = entry?.natives?.[targetKey];
        if (!entry || !targetNative) {
          throw new Error(
            `[portable] Multi-target manifest is missing sdks.${sdkId}.natives.${targetKey}`,
          );
        }
        const { natives: _prunedNatives, releaseHashes, ...rest } = entry;
        const singleReleaseHashes = releaseHashes
          ? {
              ...(releaseHashes.bundleArchiveSha256 ? { bundleArchiveSha256: releaseHashes.bundleArchiveSha256 } : {}),
              ...(releaseHashes.nativeArchiveSha256ByTarget?.[targetKey]
                ? { nativeArchiveSha256: releaseHashes.nativeArchiveSha256ByTarget[targetKey] }
                : {}),
            }
          : undefined;
        singleSdks[sdkId] = {
          ...rest,
          native: targetNative,
          ...(singleReleaseHashes && Object.keys(singleReleaseHashes).length > 0
            ? { releaseHashes: singleReleaseHashes }
            : {}),
        };
      }
      const singleManifest = {
        schemaVersion: 1,
        target: targetKey,
        sdks: singleSdks,
      };
      await fs.writeFile(manifestPath, `${JSON.stringify(singleManifest, null, 2)}\n`, 'utf8');
    }

    await verifyStagedSwarmSdks(stagedDistDir, {
      target: { platform: targetPlatform, arch: targetArch, key: targetKey },
      required: true,
    });
  }

  return { pkg, stagedDistDir, targetKey, hasSwarmSdks: hasManifest };
}

async function main() {
  const bunVersion = process.versions.bun;
  const glibcCheck = spawnSync('getconf', ['GNU_LIBC_VERSION'], { encoding: 'utf8' });
  const isGlibcLinux = glibcCheck.status === 0 && /^glibc\s+\d+\.\d+/i.test(glibcCheck.stdout.trim());
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)
    || !isGlibcLinux || !bunVersion) {
    throw new Error('Build portable packages natively on glibc Linux x64/arm64 using Bun');
  }
  const output = path.resolve(process.argv.slice(2).find((arg) => arg !== '--') || path.join(webRoot, 'portable-dist'));
  await fs.mkdir(output, { recursive: true });
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'yuri-portable-build-'));
  try {
    const root = path.join(temporary, 'yuri');
    const lib = path.join(root, 'lib');
    await fs.mkdir(path.join(root, 'runtime'), { recursive: true });
    await fs.copyFile(process.execPath, path.join(root, 'runtime/bun'));
    await fs.chmod(path.join(root, 'runtime/bun'), 0o755);
    const license = await fetch(`https://raw.githubusercontent.com/oven-sh/bun/bun-v${bunVersion}/LICENSE.md`, { signal: AbortSignal.timeout(30000) });
    if (!license.ok) throw new Error('Cannot fetch the bundled Bun license');
    await fs.writeFile(path.join(root, 'runtime/BUN-LICENSE'), await license.text());
    const { pkg } = await stageWebFilesForPortable({
      webRoot,
      destLibDir: lib,
      targetPlatform: process.platform,
      targetArch: process.arch,
    });
    await copyProductionDependencies(webRoot, lib, { runtimeOnly: true });
    const version = process.env.YURI_OPENCODE2_VERSION || await createOpenCodeUpdateDiscovery()();
    if (!isOpenCode2VersionAtLeast(version)) throw new Error('Bundled OpenCode is below the supported version floor');
    const binary = await installPinnedOpenCode2Cli({ version, dataDir: path.join(temporary, 'opencode') });
    await fs.mkdir(path.join(root, 'bin'));
    await fs.copyFile(binary, path.join(root, 'bin/opencode'));
    await fs.chmod(path.join(root, 'bin/opencode'), 0o755);
    await fs.copyFile(path.join(here, 'launcher.sh'), path.join(root, 'yuri'));
    await fs.chmod(path.join(root, 'yuri'), 0o755);
    await fs.copyFile(path.join(here, 'verify.mjs'), path.join(root, 'verify.mjs'));
    await fs.copyFile(path.join(webRoot, 'bin/install-portable.sh'), path.join(root, 'install.sh'));
    await fs.copyFile(path.resolve(webRoot, '../../LICENSE'), path.join(root, 'LICENSE'));
    await fs.copyFile(path.resolve(webRoot, '../../NOTICE'), path.join(root, 'NOTICE'));
    await assertContainedSymlinks(root);
    for (const slim of [false, true]) {
      if (slim) await fs.unlink(path.join(root, 'bin/opencode'));
      await fs.writeFile(path.join(root, 'portable.json'), JSON.stringify({
        format: 1, runtime: 'bun', version: pkg.version, platform: process.platform, arch: process.arch,
        bunVersion, opencodeVersion: slim ? null : version,
      }, null, 2));
      run(path.join(root, 'runtime/bun'), [path.join(root, 'verify.mjs'), pkg.version], {
        env: { ...process.env },
      });
      const name = `yuri-${pkg.version}-linux-${process.arch}${slim ? '-slim' : ''}.tar.gz`;
      run('tar', ['-czf', path.join(output, name), '-C', temporary, 'yuri']);
      const digest = createHash('sha256').update(await fs.readFile(path.join(output, name))).digest('hex');
      await fs.writeFile(path.join(output, `${name}.sha256`), `${digest}  ${name}\n`);
      console.log(path.join(output, name));
    }
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
