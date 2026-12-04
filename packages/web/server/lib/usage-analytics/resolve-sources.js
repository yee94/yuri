import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_DB_NAMES = ['opencode.db', 'opencode-v2.db'];

function canonicalizePath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * Discover existing local OpenCode SQLite databases in priority order,
 * deduplicated by real path. Never creates or modifies source files.
 */
export function resolveOpenCodeDbSources({
  env = process.env,
  homeDir = os.homedir(),
  explicitPaths = null,
} = {}) {
  const candidates = [];

  if (Array.isArray(explicitPaths) && explicitPaths.length > 0) {
    for (const p of explicitPaths) {
      if (typeof p === 'string' && p.trim()) {
        candidates.push(p.trim());
      }
    }
  } else {
    const dirs = [];
    if (typeof env?.OPENCODE_DATA_DIR === 'string' && env.OPENCODE_DATA_DIR.trim()) {
      dirs.push(env.OPENCODE_DATA_DIR.trim());
    }
    if (typeof env?.XDG_DATA_HOME === 'string' && env.XDG_DATA_HOME.trim()) {
      dirs.push(path.join(env.XDG_DATA_HOME.trim(), 'opencode'));
    }
    if (homeDir) {
      dirs.push(path.join(homeDir, '.local', 'share', 'opencode'));
      if (process.platform === 'darwin') {
        dirs.push(path.join(homeDir, 'Library', 'Application Support', 'opencode'));
      }
      if (process.platform === 'win32' && typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()) {
        dirs.push(path.join(env.LOCALAPPDATA.trim(), 'opencode'));
      }
    }

    for (const dir of dirs) {
      for (const filename of DEFAULT_DB_NAMES) {
        candidates.push(path.join(dir, filename));
      }
    }
  }

  const seen = new Set();
  const resolved = [];

  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile() || stat.size <= 0) continue;
      const real = canonicalizePath(candidate);
      if (seen.has(real)) continue;
      seen.add(real);
      resolved.push({
        path: real,
        sizeBytes: stat.size,
        mtimeMs: Math.round(stat.mtimeMs),
      });
    } catch {
      // File missing or unreadable; skip quietly.
    }
  }

  return resolved;
}
