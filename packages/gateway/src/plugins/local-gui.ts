import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord } from '../core/values.ts';
import { createPluginConfigStore, isPathSpec, NPM_PACKAGE_NAME_PATTERN, parseNpmSpec, resolvePathSpec } from './plugin-config.ts';

type Store = ReturnType<typeof createPluginConfigStore>;
type Entry = ReturnType<Store['listEntries']>[number];
type Gui = { file: string; options: Record<string, unknown>; local: boolean };

function contains(root: string, file: string) {
  const rel = path.relative(root, file);
  return rel !== '' && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

async function resolveExport(directory: string, pkg?: { name: string; version: string; cache: string }) {
  const root = await fs.promises.realpath(directory);
  if (pkg && !contains(await fs.promises.realpath(pkg.cache), root)) return;
  const manifest = await fs.promises.realpath(path.join(root, 'package.json'));
  if (!contains(root, manifest)) return;
  const meta: unknown = JSON.parse(await fs.promises.readFile(manifest, 'utf8'));
  if (!isRecord(meta) || !isRecord(meta.exports)) return;
  if (pkg && (meta.name !== pkg.name || meta.version !== pkg.version)) return;
  const target = meta.exports['./gui-experimental'];
  if (typeof target !== 'string' || !target.startsWith('./') || !target.endsWith('.cjs')) return;
  const candidate = path.resolve(root, target);
  if (!contains(root, candidate)) return;
  const file = await fs.promises.realpath(candidate);
  if (contains(root, file) && file.endsWith('.cjs') && (await fs.promises.stat(file)).isFile()) return file;
}

async function npmExport(spec: string, version: string) {
  const parsed = parseNpmSpec(spec);
  if (!('name' in parsed) || !NPM_PACKAGE_NAME_PATTERN.test(parsed.name)) return;
  const tag = parsed.version ?? 'latest';
  if (!/^[\w.+~-]+$/.test(tag)) return;
  const cache = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'opencode', 'npm');
  const base = path.join(cache, `${parsed.name}@${tag}`);
  const installs = (await fs.promises.readdir(base)).filter(id => /^\d+$/.test(id)).sort((a, b) => Number(b) - Number(a));
  for (const id of installs) {
    const file = await resolveExport(path.join(base, id, 'node_modules', parsed.name), { name: parsed.name, version, cache }).catch(() => undefined);
    if (file) return file;
  }
}

function localPath(entry: Entry) {
  if (entry.spec.startsWith('file://')) return fileURLToPath(entry.spec);
  if (isPathSpec(entry.spec)) return resolvePathSpec(entry.spec, os.homedir(), path.dirname(entry.sourcePath));
}

function sameLocalPath(a: string | undefined, b: string): boolean {
  if (!a) return false;
  if (a === b || path.resolve(a) === path.resolve(b)) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

function matchesNpmTarget(spec: string, target: string, version: string): boolean {
  if (spec === target) return true;
  const parsed = parseNpmSpec(spec);
  if (!('name' in parsed) || parsed.name !== target) return false;
  return parsed.version === null || parsed.version === version || parsed.version === 'latest';
}

/** Only global config can authorize code. The runtime supplies the active id and exact installed version. */
export function localGuiResolver(store: Store) {
  let entries: Entry[];
  try {
    entries = store
      .listEntries(null)
      .filter((entry) => entry.enabled !== false && entry.options?.enabled !== false);
  } catch {
    return;
  }
  if (!entries.length) return;
  return async (row: unknown): Promise<Gui | undefined> => {
    if (!isRecord(row) || typeof row.id !== 'string' || !isRecord(row.state) || row.state.status !== 'active'
      || !isRecord(row.features) || row.features.gui === true || !isRecord(row.source)) return;
    const source = row.source;
    try {
      if (source.type === 'package' && typeof source.target === 'string' && typeof source.version === 'string') {
        const entry = entries.find((item) => matchesNpmTarget(item.spec, source.target as string, source.version as string));
        const file = entry && await npmExport(entry.spec, source.version);
        if (entry && file) return { file, local: false, options: entry.options ?? {} };
      }
      if (source.type === 'local' && typeof source.path === 'string') {
        const entry = entries.find((item) => sameLocalPath(localPath(item), source.path as string));
        const file = entry && await resolveExport(source.path);
        if (entry && file) return { file, local: true, options: entry.options ?? {} };
      }
    } catch { /* A missing or invalid package leaves other inventory rows intact. */ }
  };
}

export async function readLocalGui(gui: Gui) {
  const code = await fs.promises.readFile(gui.file, 'utf8');
  const revision = createHash('sha256').update(JSON.stringify(gui.options)).update('\0').update(code).digest('hex');
  return { code, revision, options: gui.options };
}

/** OpenCode no longer watches CJS. Watch parent directories so atomic editor saves also work. */
export function localGuiWatches(changed: (id: string) => void) {
  const watches = new Map<string, { file: string; watcher: fs.FSWatcher }>();
  function sync(files: Map<string, string>) {
    for (const [id, current] of watches) {
      if (files.get(id) === current.file) continue;
      current.watcher.close();
      watches.delete(id);
    }
    for (const [id, file] of files) {
      if (watches.has(id)) continue;
      try {
        const watcher = fs.watch(path.dirname(file), { persistent: false }, (_, name) => {
          if (!name || name === path.basename(file)) changed(id);
        });
        watcher.on('error', () => {
          watcher.close();
          if (watches.get(id)?.watcher === watcher) watches.delete(id);
        });
        watches.set(id, { file, watcher });
      } catch { /* Loading still works when the host has exhausted its watch quota. */ }
    }
  }
  return { sync, close: () => sync(new Map()) };
}
