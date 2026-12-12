import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = '@yuriai/web';

/** Same rule as the CLI's `getDataDir()`, which owns the `run/` pid and instance files. */
export function resolveCliDataDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const configured = env.YURI_DATA_DIR?.trim();
  return configured ? path.resolve(configured) : path.join(home, '.config', 'yuri');
}

export interface PortableInstallation {
  /** `<install>/versions/<release>` or a manually extracted archive root. */
  readonly root: string;
  readonly launcher: string;
}

/** Walks up from a bundled module to the published `@yuriai/web` package; null in source checkouts. */
export function resolvePackageRoot(fromUrl: string = import.meta.url): string | null {
  try {
    let dir = path.dirname(fileURLToPath(fromUrl));
    for (let depth = 0; depth < 6; depth += 1) {
      const manifest = path.join(dir, 'package.json');
      if (fs.existsSync(manifest)) {
        const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { name?: unknown };
        if (pkg.name === PACKAGE_NAME) return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Treated as a development installation by the caller.
  }
  return null;
}

/** Self-contained layout: `<root>/portable.json` beside `<root>/lib` (the package root). */
export function readPortableInstallation(packageRoot: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): PortableInstallation | null {
  const root = path.dirname(packageRoot);
  const marker = path.join(root, 'portable.json');
  if (!fs.existsSync(marker)) return null;
  const manifest = JSON.parse(fs.readFileSync(marker, 'utf8')) as Record<string, unknown>;
  const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as Record<string, unknown>;
  if (path.basename(packageRoot) !== 'lib' || manifest.format !== 1 || pkg.name !== PACKAGE_NAME
    || manifest.version !== pkg.version || manifest.platform !== platform || manifest.arch !== arch) {
    throw new Error('Invalid Yuri portable installation; reinstall the matching Linux release');
  }
  return { root, launcher: path.join(root, 'yuri') };
}

/** An installer-managed layout is `<install-dir>/versions/<release>/lib` with `<install-dir>/current`. */
export function isInstallerManagedPortable(packageRoot: string): boolean {
  return path.basename(path.resolve(packageRoot, '../..')) === 'versions';
}

const real = (target: string) => {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
};

function capture(command: string, args: string[]): string | null {
  try {
    const result = spawnSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
      windowsHide: true,
    });
    return result.status === 0 ? result.stdout.trim() || null : null;
  } catch {
    return null;
  }
}

export type PackageManagerName = 'npm' | 'pnpm' | 'yarn' | 'bun';

function globalRoots(pm: PackageManagerName): string[] {
  const roots: Array<string | null> = [];
  if (pm === 'yarn') {
    const dir = capture('yarn', ['global', 'dir']);
    roots.push(dir && path.join(dir, 'node_modules'));
  } else if (pm === 'bun') {
    const bin = capture('bun', ['pm', 'bin', '-g']);
    if (bin) roots.push(path.resolve(bin, '..', 'install', 'global', 'node_modules'), path.resolve(bin, '..', '..', 'node_modules'));
  } else {
    roots.push(capture(pm, ['root', '-g']));
  }
  return roots.filter((root): root is string => Boolean(root));
}

function hintedPackageManagers(packageRoot: string): PackageManagerName[] {
  const normalized = packageRoot.replaceAll('\\', '/').toLowerCase();
  const hinted: PackageManagerName[] = [];
  if (normalized.includes('/pnpm/') || normalized.includes('/.pnpm/')) hinted.push('pnpm');
  if (normalized.includes('/.bun/')) hinted.push('bun');
  if (normalized.includes('/yarn/')) hinted.push('yarn');
  const forced = process.env.YURI_PACKAGE_MANAGER?.trim();
  if (forced && ['npm', 'pnpm', 'yarn', 'bun'].includes(forced)) hinted.unshift(forced as PackageManagerName);
  return [...new Set([...hinted, 'npm', 'pnpm', 'yarn', 'bun'] as PackageManagerName[])];
}

export interface NpmInstallation {
  readonly packageManager: PackageManagerName;
  /** Stable global entry that the package manager replaces on update. */
  readonly installationPath: string;
}

/** Finds the package manager whose global root provably owns this exact package directory. */
export function detectNpmOwner(packageRoot: string): NpmInstallation | null {
  const current = real(packageRoot);
  if (!current) return null;
  for (const packageManager of hintedPackageManagers(packageRoot)) {
    for (const root of globalRoots(packageManager)) {
      const installationPath = path.join(root, '@yuriai', 'web');
      if (real(installationPath) === current) return { packageManager, installationPath };
    }
  }
  return null;
}
