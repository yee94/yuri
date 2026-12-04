import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';

async function readGitPointer(file) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) return null;
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer);
    return bytesRead < buffer.length ? buffer.toString('utf8', 0, bytesRead).trim() : null;
  } finally {
    await handle.close();
  }
}

async function readCheckout(directory) {
  if (!path.isAbsolute(directory)) return;
  const directoryStat = await stat(directory).catch(error => {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  });
  if (!directoryStat?.isDirectory()) return;
  for (let root = directory; ; root = path.dirname(root)) {
    const marker = path.join(root, '.git');
    const entry = await stat(marker).catch(error => {
      if (error?.code !== 'ENOENT') throw error;
    });
    if (entry) {
      let gitDir = marker;
      let linked = false;
      if (entry.isFile()) {
        const pointer = /^gitdir: (.+)$/i.exec(await readGitPointer(marker) ?? '');
        if (!pointer) return;
        gitDir = path.resolve(root, pointer[1]);
        linked = await stat(path.join(gitDir, 'commondir')).then(info => info.isFile(), error => {
          if (error?.code !== 'ENOENT') throw error;
          return false;
        });
      } else if (!entry.isDirectory()) return;
      const head = await readGitPointer(path.join(gitDir, 'HEAD'));
      const branch = /^ref: refs\/heads\/([^\s]+)$/.exec(head ?? '')?.[1] ?? null;
      if (branch || /^[a-f0-9]{40,64}$/i.test(head ?? '')) return { path: root.replace(/\\/g, '/'), linked, branch };
      return;
    }
    if (root === path.dirname(root)) return;
  }
}

/** Enrich existing snapshots only; never enumerate repositories or load sessions. */
export function createSessionCheckoutSnapshot({ isLocal, runtimeKey, now = Date.now }) {
  const cache = new Map();
  let generation = 0;
  let key;
  return async (snapshot) => {
    const identity = runtimeKey();
    if (key !== identity) {
      key = identity;
      generation++;
      cache.clear();
    }
    if (!isLocal()) return snapshot;
    const current = generation;
    const directories = [...snapshot.directories];
    let next = 0;
    const enrich = async () => {
      while (next < directories.length && isLocal() && runtimeKey() === identity && generation === current) {
        const index = next++;
        const entry = directories[index];
        if (!entry.sessions.length) continue;
        let lookup = cache.get(entry.directory);
        if (!lookup || lookup.until <= now()) {
          const previous = lookup?.value;
          lookup = { until: Infinity, value: readCheckout(entry.directory).catch(() => previous) };
          cache.set(entry.directory, lookup);
          const active = lookup;
          void active.value.then(() => { active.until = now() + 5_000; });
          if (cache.size > 512) cache.delete(cache.keys().next().value);
        }
        const checkout = await lookup.value;
        if (checkout) directories[index] = { ...entry, checkout };
      }
    };
    await Promise.all(directories.slice(0, 4).map(enrich));
    return isLocal() && runtimeKey() === identity && generation === current ? { ...snapshot, directories } : snapshot;
  };
}
