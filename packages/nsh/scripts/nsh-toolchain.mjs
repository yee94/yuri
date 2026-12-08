import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const nshVersion = '0.8.0';
export const nshRevision = 'decbf683366c6868554c2783ee9df9b2d0182c46';
export const defaultBundledNshBin = path.join(packageRoot, `.nsh/toolchain/nightly-${nshRevision.slice(0, 7)}/bin/nsh`);

export function assertNshRevision(executable) {
  const [name, version, revision] = execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim().split(/\s+/);
  if (name !== 'nsh' || version !== nshVersion || revision?.replace(/^\(|\)$/g, '') !== nshRevision.slice(0, 7)) {
    throw new Error(`Use the NSH CLI built from ${nshRevision}; set NSH_BIN or install it at ${defaultBundledNshBin}`);
  }
}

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
