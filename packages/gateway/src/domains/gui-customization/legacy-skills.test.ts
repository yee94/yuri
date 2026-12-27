import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { backupLegacySkill, previewLegacyBindings, previewLegacySkills, restoreLegacySkill } from './legacy-skills.ts';
import { readPrivateSkill } from './private-skills.ts';
import { PRIVATE_SKILLS } from './session-skill.ts';

let root: string;
let skillsRoot: string;
let yuriDataDir: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-skills-'));
  skillsRoot = path.join(root, 'skills');
  yuriDataDir = path.join(root, 'data');
  await fs.mkdir(yuriDataDir);
});

afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

async function fixture() {
  for (const { id, assetSubdir } of PRIVATE_SKILLS) {
    const destination = path.join(skillsRoot, id);
    await fs.cp(path.join(import.meta.dirname, assetSubdir), destination, { recursive: true });
    await fs.writeFile(path.join(destination, '.yuri-managed'), `${id}\n`);
  }
  const rows = await previewLegacySkills(skillsRoot);
  expect(rows.map(row => row.status)).toEqual(['matched', 'matched']);
  return { id: 'yuri', revision: rows[0]!.revision!, skillsRoot, yuriDataDir, authorized: true, isUnused: async () => true };
}

it('reads both private catalogs and allowlisted references without installing or exposing paths', async () => {
  for (const { id, documents } of PRIVATE_SKILLS) {
    for (const resource of documents) expect((await readPrivateSkill(id, resource)).length).toBeGreaterThan(0);
  }
  await expect(readPrivateSkill('yuri', '../fleet-client.mjs')).rejects.toThrow();
  await expect(readPrivateSkill('change-yuri', 'references/projects.md')).rejects.toThrow();
  expect(await previewLegacySkills(skillsRoot)).toEqual([]);
  expect(await fs.readdir(root)).toEqual(['data']);
});

it('requires explicit consent, exact revision and confirmed disuse before reversible backup', async () => {
  const action = await fixture();
  await expect(backupLegacySkill({ ...action, authorized: false })).rejects.toThrow('authorized');
  await expect(backupLegacySkill({ ...action, revision: 'other' })).rejects.toThrow('authorized');
  await expect(backupLegacySkill({ ...action, isUnused: async () => false })).rejects.toThrow('in use');
  expect(await fs.readdir(yuriDataDir)).toEqual([]);
  const backup = await backupLegacySkill(action);
  expect(await fs.readdir(skillsRoot)).toEqual(['change-yuri']);
  await fs.mkdir(path.join(skillsRoot, 'yuri'));
  await expect(restoreLegacySkill({ ...action, ...backup })).rejects.toThrow('occupied');
  await fs.rmdir(path.join(skillsRoot, 'yuri'));
  await restoreLegacySkill({ ...action, ...backup });
  expect((await previewLegacySkills(skillsRoot))[0]?.revision).toBe(action.revision);
});

it('reports legacy binding counts and known instruction keys without reading credentials', async () => {
  const helpers = path.join(yuriDataDir, 'session-skills');
  await fs.mkdir(path.join(helpers, 'yuri-customization-123456789abcdef0'), { recursive: true });
  await fs.symlink(path.join(root, 'missing'), path.join(helpers, '.scheduled-task-skill-auth-123456789abcdef0.json'));
  expect(await previewLegacyBindings(yuriDataDir, ['user', 'yuri.fleet', 'yuri.workspace'])).toEqual({
    instructions: ['yuri.fleet', 'yuri.workspace'], helperDirectories: 1, credentialFiles: 1, bridgeSecretPresent: false,
  });
  expect((await previewLegacyBindings(yuriDataDir)).instructions).toBeNull();
});

it('retains edited and unknown releases, linked files, and unrecognized content after preview', async () => {
  const action = await fixture();
  const legacy = path.join(skillsRoot, 'yuri-customization');
  await fs.mkdir(legacy);
  await fs.writeFile(path.join(legacy, '.yuri-managed'), 'yuri-customization\n');
  const file = path.join(skillsRoot, 'yuri', 'SKILL.md');
  await fs.appendFile(file, 'User edit');
  const linked = path.join(skillsRoot, 'change-yuri', 'SKILL.md');
  await fs.rename(linked, path.join(root, 'outside'));
  await fs.symlink(path.join(root, 'outside'), linked);
  expect((await previewLegacySkills(skillsRoot)).map(row => row.status)).toEqual(['modified', 'unverified', 'unverified']);
  await expect(backupLegacySkill(action)).rejects.toThrow('changed');
  expect(await fs.readFile(file, 'utf8')).toContain('User edit');
  expect(await fs.readdir(yuriDataDir)).toEqual([]);
});
