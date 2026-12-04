const MAX_DIRECTORIES = 1024;
const MAX_RESULTS = 100;
const SKIPPED = new Set(['node_modules', 'vendor', 'dist', 'build', 'target', 'venv', '__pycache__', 'go', 'snap']);
const MAC_PROTECTED = new Set(['Applications', 'Desktop', 'Documents', 'Downloads', 'Library', 'Movies', 'Music', 'Pictures', 'Public']);

const isUnavailable = (error) => ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error?.code);

async function readRepository(fs, path, directory) {
  const git = path.join(directory, '.git');
  const head = path.join(git, 'HEAD');
  try {
    const stat = await fs.lstat(head);
    if (!stat.isFile() || stat.size > 4096) return null;
    const value = (await fs.readFile(head, 'utf8')).trim();
    const branch = /^ref: refs\/heads\/([^\s]+)$/.exec(value)?.[1]
      ?? (/^(?:[\da-f]{40}|[\da-f]{64})$/i.test(value) ? value.slice(0, 7) : null);
    if (!branch) return null;
    for (const file of ['logs/HEAD', 'index']) {
      const metadata = await fs.lstat(path.join(git, file)).catch((error) => {
        if (!isUnavailable(error)) throw error;
        return null;
      });
      if (metadata?.isFile()) return { path: directory, branch, activity: metadata.mtimeMs };
    }
    return { path: directory, branch, activity: stat.mtimeMs };
  } catch (error) {
    if (isUnavailable(error)) return null;
    throw error;
  }
}

export async function findRecentRepositories({ fs, path, home, projectPaths, platform, signal }) {
  const protectedRoots = platform === 'darwin' ? MAC_PROTECTED : new Set();
  const canScan = (entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED.has(entry.name);
  const roots = new Map([[home, { path: home, depth: 3 }]]);
  for (const projectPath of projectPaths) {
    const parent = path.dirname(projectPath);
    const relative = path.relative(home, parent);
    const top = relative.split(path.sep)[0];
    if (!path.isAbsolute(parent) || parent === path.dirname(parent) || parent === path.dirname(home)
      || !relative || protectedRoots.has(top) || (top.startsWith('.') && top !== '..')) continue;
    roots.set(parent, { path: parent, depth: 2 });
    if (roots.size >= 32) break;
  }
  const queue = [...roots.values()];
  const seen = new Set(roots.keys());
  const result = [];
  let index = 0;
  while (index < queue.length) {
    signal.throwIfAborted();
    const batch = await Promise.all(queue.slice(index, index + 16).map(async ({ path: directory, depth }) => {
      let entries;
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (directory !== home && isUnavailable(error)) return null;
        throw error;
      }
      const repo = directory !== home && entries.some((entry) => entry.name === '.git' && entry.isDirectory())
        ? await readRepository(fs, path, directory) : null;
      return { directory, depth, entries, repo };
    }));
    signal.throwIfAborted();
    for (const item of batch) {
      if (!item) continue;
      const { directory, depth, entries, repo } = item;
      if (repo) result.push(repo);
      if (repo || depth === 0) continue;
      for (const entry of entries) {
        if (queue.length >= MAX_DIRECTORIES) break;
        if (!canScan(entry) || directory === home && protectedRoots.has(entry.name)) continue;
        const child = path.join(directory, entry.name);
        if (seen.has(child)) continue;
        seen.add(child);
        queue.push({ path: child, depth: depth - 1 });
      }
    }
    index += batch.length;
  }
  return result.sort((left, right) => right.activity - left.activity || left.path.localeCompare(right.path))
    .slice(0, MAX_RESULTS).map(({ path, branch }) => ({ path, branch }));
}
