import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename } from 'node:fs/promises';
import path from 'node:path';
import { CUSTOMIZATION_SKILL_KEY, FLEET_SKILL_KEY, PRIVATE_SKILLS } from './session-skill.ts';
import { WORKSPACE_INSTRUCTION_KEY } from './projects-lifecycle.ts';
import { SCHEDULED_TASK_SKILL_KEY } from '../automation/scheduled-tasks-session-skill.ts';

// Pinned to complete pre-migration releases. Never trust a digest supplied by the installation.
const released = new Map([
  ['yuri', '771a46d09dbaffb7b46b4f104409ed97c832f922b253fc8b18e2872dbd25cf9a'],
  ['change-yuri', '03ae8647321900e68d292d8b61a72b899d409561e3bf01811aa303616f590dc0'],
]);
const candidates = [...released.keys(), 'yuri-customization', 'yuri-gui-customization'];

interface Residue {
  id: string;
  status: 'unverified' | 'modified' | 'matched';
  revision?: string;
}

async function inspect(root: string, id: string): Promise<Residue | null> {
  const directory = path.join(root, id);
  const unsafe: Residue = { id, status: 'unverified' };
  const changed: Residue = { id, status: 'modified' };
  try {
    if (!(await lstat(root)).isDirectory() || !(await lstat(directory)).isDirectory()) return unsafe;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const spec = PRIVATE_SKILLS.find((entry) => entry.id === id);
  if (!spec) return unsafe;
  try {
    const marker = '.yuri-managed';
    const names = [marker, ...spec.documents].sort();
    const files = await readdir(directory);
    if (!files.includes(marker)) return unsafe;
    if (files.length !== 3 || !(await lstat(path.join(directory, 'references'))).isDirectory()) return changed;
    const references = await readdir(path.join(directory, 'references'));
    if (references.length !== names.length - 2) return changed;
    const digest = createHash('sha256');
    for (const name of names) {
      const file = path.join(directory, name);
      const stat = await lstat(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return unsafe;
      const bytes = await readFile(file);
      if (name === marker && !bytes.equals(Buffer.from(`${id}\n`))) return unsafe;
      digest.update(`${name}\0${createHash('sha256').update(bytes).digest('hex')}\n`);
    }
    const revision = digest.digest('hex');
    return revision === released.get(id) ? { id, status: 'matched', revision } : changed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return changed;
    throw error;
  }
}

/** Read-only inventory. A match alone never authorizes cleanup. */
export async function previewLegacySkills(skillsRoot: string): Promise<Residue[]> {
  const rows = await Promise.all(candidates.map((id) => inspect(skillsRoot, id)));
  return rows.filter((row): row is Residue => row !== null);
}

/** Inventory only. Never read bridge secrets, decode commands, or mutate a shared session. */
export async function previewLegacyBindings(yuriDataDir: string, instructionKeys?: readonly string[]) {
  const directory = path.join(yuriDataDir, 'session-skills');
  const knownKeys = [CUSTOMIZATION_SKILL_KEY, FLEET_SKILL_KEY, WORKSPACE_INSTRUCTION_KEY, SCHEDULED_TASK_SKILL_KEY];
  const instructions = instructionKeys ? knownKeys.filter(key => instructionKeys.includes(key)) : null;
  let names: string[];
  try {
    if (!(await lstat(directory)).isDirectory()) throw new Error('Unsafe helper location');
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    names = [];
  }
  return {
    instructions,
    helperDirectories: names.filter(name => /^(?:yuri-customization-)?[a-f0-9]{16}$/.test(name)).length,
    credentialFiles: names.filter(name => /^\.(?:scheduled-task|gateway)-skill-auth-[a-f0-9]{16}\.json$/.test(name)).length,
    bridgeSecretPresent: names.includes('.skill-bridge-secret'),
  };
}

interface LegacyAction {
  readonly skillsRoot: string;
  readonly yuriDataDir: string;
  readonly id: string;
  readonly revision: string;
  readonly authorized: boolean;
  /** Host holds exclusive maintenance access until the action completes. Unknown usage fails closed. */
  readonly isUnused: (id: string) => Promise<boolean>;
}

async function checkedPaths(action: LegacyAction) {
  if (action.authorized !== true || !released.has(action.id) || released.get(action.id) !== action.revision) {
    throw new Error('Legacy skill action not authorized');
  }
  if (!(await lstat(action.skillsRoot)).isDirectory() || !(await lstat(action.yuriDataDir)).isDirectory()) {
    throw new Error('Unsafe legacy skill location');
  }
  const root = await realpath(action.skillsRoot);
  const data = await realpath(action.yuriDataDir);
  const relative = path.relative(root, data);
  if (!(relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative))) {
    throw new Error('Backups must be outside skill discovery');
  }
  if (await action.isUnused(action.id) !== true) throw new Error('Legacy skill may still be in use');
  return { root, backups: path.join(data, 'legacy-skill-backups') };
}

/** Move the entire verified directory atomically. Cross-device moves fail without deleting the original. */
export async function backupLegacySkill(action: LegacyAction) {
  action = { ...action };
  const { root, backups } = await checkedPaths(action);
  if ((await inspect(root, action.id))?.revision !== action.revision) throw new Error('Legacy skill changed');
  await mkdir(backups, { recursive: true, mode: 0o700 });
  if (!(await lstat(backups)).isDirectory()) throw new Error('Unsafe backup location');
  const target = await mkdtemp(path.join(backups, 'backup-'));
  await rename(path.join(root, action.id), path.join(target, action.id));
  return { backupID: path.basename(target), id: action.id, revision: action.revision };
}

export async function restoreLegacySkill(action: LegacyAction & { readonly backupID: string }) {
  action = { ...action };
  const { root, backups } = await checkedPaths(action);
  if (!/^backup-[a-zA-Z0-9]{6}$/.test(action.backupID) || !(await lstat(backups)).isDirectory()) {
    throw new Error('Invalid legacy backup');
  }
  const source = path.join(backups, action.backupID);
  if ((await inspect(source, action.id))?.revision !== action.revision) throw new Error('Legacy backup changed');
  if (await inspect(root, action.id)) throw new Error('Skill location already occupied');
  await rename(path.join(source, action.id), path.join(root, action.id));
}
