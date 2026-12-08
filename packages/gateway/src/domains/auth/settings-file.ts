import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { GatewayConfigData } from '../../core/config.ts';

export type Settings = Record<string, unknown>;

export interface SettingsFile {
  /** Lenient read: any failure maps to `{}`. Never use it to decide that a key is missing. */
  readonly read: () => Promise<Settings>;
  /** Throws on a corrupt or unreadable file; only a missing file reads as `{}`. */
  readonly readStrict: () => Promise<Settings>;
  readonly update: (mutate: (current: Settings) => Settings) => Promise<Settings>;
}

const queues = new Map<string, Promise<unknown>>();

export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, content, { mode: 0o600 });
  await fs.rename(tmp, filePath);
}

export function createSettingsFile(
  config: Pick<GatewayConfigData, 'settingsPath' | 'settingsPersistLock'>,
): SettingsFile {
  const filePath = config.settingsPath;

  const readStrict = async (): Promise<Settings> => {
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('settings file is not an object');
    return parsed as Settings;
  };

  return {
    readStrict,
    read: () => readStrict().catch(() => ({})),
    update(mutate) {
      const run = async () => {
        const work = async () => {
          const next = mutate(await readStrict());
          await writeFileAtomic(filePath, JSON.stringify(next, null, 2));
          return next;
        };
        return config.settingsPersistLock ? config.settingsPersistLock(work) : work();
      };
      const result = (queues.get(filePath) ?? Promise.resolve()).then(run, run);
      queues.set(filePath, result.catch(() => {}));
      return result;
    },
  };
}
