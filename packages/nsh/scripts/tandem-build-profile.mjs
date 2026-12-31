import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  readTandemBuildProfile as readSharedTandemBuildProfile,
  validateTandemBuildProfile,
} from '../../web/scripts/swarm-sdks.mjs';

export { validateTandemBuildProfile };

export async function readTandemBuildProfile(env = process.env) {
  const resolved = await readSharedTandemBuildProfile(env);
  if (!resolved.configured || !resolved.profile) return null;
  return resolved.profile;
}

export async function stageTandemBuildProfile(targetDir, env = process.env) {
  const resolved = await readSharedTandemBuildProfile(env);
  if (!resolved.configured || !resolved.profile || !resolved.serialized) return null;
  const dest = path.join(targetDir, 'TandemBuildProfile.json');
  await writeFile(dest, resolved.serialized, 'utf8');
  return { dest, profile: resolved.profile, sha256: resolved.sha256 };
}
