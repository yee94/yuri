import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { GatewayConfigData } from '../../core/config.ts';

export type Settings = Record<string, unknown>;

export interface SettingsStore {
  readonly read: () => Promise<Settings>;
  readonly persist: (changes: Settings | ((current: Settings) => Settings | Promise<Settings>)) => Promise<Settings>;
}

const locks = new Map<string, Promise<unknown>>();

export async function writeFileAtomic(target: string, content: string | Uint8Array, mode?: number): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const existing = await fs.stat(target).catch(() => null);
  const temporary = `${target}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fs.writeFile(temporary, content, { mode: mode ?? (existing ? existing.mode & 0o777 : 0o644) });
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** Only ENOENT means first run: a corrupt file must never be replaced by a merge over `{}`. */
export async function readJsonObject(filePath: string): Promise<Settings> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${path.basename(filePath)} is malformed (non-object payload)`);
  }
  return parsed as Settings;
}

export function createSettingsStore(config: GatewayConfigData): SettingsStore {
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    if (config.settingsPersistLock) return config.settingsPersistLock(work);
    const previous = locks.get(config.settingsPath) ?? Promise.resolve();
    const next = previous.then(work, work);
    locks.set(config.settingsPath, next.catch(() => {}));
    return next;
  };

  return {
    read: () => readJsonObject(config.settingsPath),
    persist: (changes) =>
      exclusive(async () => {
        const current = await readJsonObject(config.settingsPath);
        const resolved = typeof changes === 'function' ? await changes(current) : changes;
        const next: Settings = { ...current, ...resolved };
        await writeFileAtomic(config.settingsPath, JSON.stringify(next, null, 2), 0o600);
        return next;
      }),
  };
}

export interface LocalProject {
  readonly id: string;
  readonly path: string;
  readonly paths?: string[];
  readonly [key: string]: unknown;
}

export function localProjects(settings: Settings): LocalProject[] {
  if (!Array.isArray(settings.projects)) return [];
  return settings.projects.filter(
    (entry): entry is LocalProject =>
      Boolean(entry) && typeof entry.id === 'string' && typeof entry.path === 'string' && !entry.hostId,
  );
}

export const projectRoots = (project: LocalProject): string[] =>
  [project.path, ...(Array.isArray(project.paths) ? project.paths : [])].filter(
    (entry) => typeof entry === 'string' && path.isAbsolute(entry),
  );
