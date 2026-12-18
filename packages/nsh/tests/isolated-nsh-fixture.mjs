import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.json']);

/**
 * Stages an isolated NSH app directory inside `temporary/nsh` with local `assets/`
 * and a symlinked `temporary/ui -> ../ui` sibling so `nsh build`/`nsh test` satisfies
 * v0.7.2's app-root asset boundary without modifying repository files.
 */
export function stageIsolatedNshRoot(root, temporary) {
  const appDir = path.join(temporary, 'nsh');
  mkdirSync(appDir, { recursive: true });
  for (const [name, target] of [
    ['ui', path.resolve(root, '../ui')],
    ['web', path.resolve(root, '../web')],
    ['node_modules', path.resolve(root, '../../node_modules')],
  ]) {
    const link = path.join(temporary, name);
    if (!existsSync(link) && existsSync(target)) {
      symlinkSync(target, link, 'dir');
    }
  }
  const pkgNodeModules = path.join(root, 'node_modules');
  const appNodeModules = path.join(appDir, 'node_modules');
  if (!existsSync(appNodeModules) && existsSync(pkgNodeModules)) {
    symlinkSync(pkgNodeModules, appNodeModules, 'dir');
  }
  const assetsDir = path.join(root, 'assets');
  if (existsSync(assetsDir)) {
    cpSync(assetsDir, path.join(appDir, 'assets'), { recursive: true });
  }
  for (const folder of ['kit', 'android-glass']) {
    const source = path.join(root, folder);
    if (!existsSync(source)) continue;
    mkdirSync(path.join(appDir, folder), { recursive: true });
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.includes('.test.')) continue;
      if (!SOURCE_EXTENSIONS.has(path.extname(entry.name))) continue;
      copyFileSync(path.join(source, entry.name), path.join(appDir, folder, entry.name));
    }
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (entry.name.includes('.test.')) continue;
    const ext = path.extname(entry.name);
    if (!SOURCE_EXTENSIONS.has(ext)) continue;
    copyFileSync(path.join(root, entry.name), path.join(appDir, entry.name));
  }
  return appDir;
}
