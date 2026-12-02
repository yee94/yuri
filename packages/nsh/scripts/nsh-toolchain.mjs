import { accessSync, constants } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const nshVersion = '0.8.0';
export const defaultBundledNshBin = path.join(packageRoot, `.nsh/toolchain/v${nshVersion}/bin/nsh`);

export function resolveNshBinSync() {
  if (process.env.NSH_BIN) return process.env.NSH_BIN;
  try {
    accessSync(defaultBundledNshBin, constants.X_OK);
    return defaultBundledNshBin;
  } catch {
    return 'nsh';
  }
}

export async function resolveNshExecutable(override = process.env.NSH_BIN) {
  const value = override || resolveNshBinSync();
  const candidates = value.includes('/')
    ? [path.resolve(value)]
    : (process.env.PATH ?? '').split(path.delimiter).map(dir => path.join(dir, value));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch {
      /* Try the next PATH entry. */
    }
  }
  throw new Error(`Cannot find executable ${value}; set NSH_BIN`);
}
