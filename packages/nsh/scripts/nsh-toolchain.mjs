import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const nshVersion = '0.12.0';
export const nshRevision = '7b4d3a743925613d6b709ed111032741c7f49383';
export const nshCliReleaseArchives = {
  'macos-ARM64': {
    asset: 'nsh-macos-arm64.tar.gz',
    sha256: '630bf19f5a5c056029a3d6d87053ba3432773b0d5abc936663c8932dd75ed5b2',
  },
  'win-x64': {
    asset: 'nsh-windows-x86_64.zip',
    sha256: 'd2301b25c0356f74ff3fdbcf738a527f0eaec168ede43b5263639e7460073430',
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
