import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const nshVersion = '0.11.0';
export const nshRevision = '02c8f4fbae450c705340178e1ce34e49a44961c8';
export const nshCliReleaseArchives = {
  'macos-ARM64': {
    asset: 'nsh-macos-arm64.tar.gz',
    sha256: '0a226c02f5fed9f2259394f8aabd0ffb5bbdbdf226711ea4be429639ca91761c',
  },
  'win-x64': {
    asset: 'nsh-windows-x86_64.zip',
    sha256: '3872f4cb9644823488c3324f5f98fb683cda577813d0f3163d3d110a228822f6',
  },
};
const nshExecutableName = process.platform === 'win32' ? 'nsh.exe' : 'nsh';
export const defaultBundledNshBin = path.join(packageRoot, `.nsh/toolchain/nightly-${nshRevision.slice(0, 7)}/bin/${nshExecutableName}`);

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
    return nshExecutableName;
  }
}

export async function resolveNshExecutable(override = process.env.NSH_BIN) {
  const value = override || resolveNshBinSync();
  const hasPathSep = path.isAbsolute(value) || value.includes('/') || value.includes('\\');
  const candidates = hasPathSep
    ? [path.resolve(value)]
    : (process.env.PATH ?? '').split(path.delimiter).map(dir => path.join(dir, value));
  for (const candidate of candidates) {
    try {
      await access(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
      return await realpath(candidate);
    } catch {
      /* Try the next PATH entry. */
    }
  }
  throw new Error(`Cannot find executable ${value}; set NSH_BIN`);
}
