import type { ChangesSource, HistoricalChange } from './chat-changes-model';

type DesktopTurnSource = Extract<ChangesSource, { kind: 'turn' }>;

function hashText(value: string | undefined): string {
  if (value === undefined) return '';
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${value.length}:${(hash >>> 0).toString(36)}`;
}

export function hasUsableDiffBody(file?: HistoricalChange | null): file is HistoricalChange {
  if (!file) return false;
  if (file.isBinary === true) return true;
  if (typeof file.patch === 'string' && file.patch.trim().length > 0) return true;
  if (typeof file.before === 'string' && typeof file.after === 'string') return true;
  return false;
}

/**
 * True when a non-binary diff payload represents zero actual changes (empty
 * unified patch, or identical before/after text after an external commit).
 */
export function isEmptyDiffContent(file?: HistoricalChange | null): boolean {
  if (!file || file.isBinary === true) return false;
  if (typeof file.patch === 'string') {
    return !file.patch.trim() && file.before === undefined && file.after === undefined;
  }
  if (typeof file.before === 'string' && typeof file.after === 'string') {
    return file.before === file.after;
  }
  return false;
}

export function isCompleteTurnSource(
  src: Pick<DesktopTurnSource, 'files'> | null | undefined,
): boolean {
  return Boolean(src && src.files.length > 0 && src.files.every(file => hasUsableDiffBody(file)));
}

export function computeDesktopTurnSourceKey(src: DesktopTurnSource | null | undefined): string {
  if (!src) return '';
  const filesSig = src.files.map(file => [
    file.path,
    file.repoDirectory ?? '',
    file.repoRelativePath ?? '',
    file.status ?? '',
    file.additions ?? '',
    file.deletions ?? '',
    file.isBinary ? 1 : 0,
    hashText(file.patch),
    hashText(file.before),
    hashText(file.after),
  ]);
  return JSON.stringify([
    src.directory,
    src.sessionID,
    src.messageID,
    src.revision ?? '',
    filesSig,
  ]);
}

export function relativeDiffPath(filePath: string, directory: string): string {
  const normFile = filePath.replace(/\\/g, '/').trim();
  const normDir = directory.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normDir && normFile.startsWith(`${normDir}/`)) {
    return normFile.slice(normDir.length + 1);
  }
  return normFile;
}

export function matchesDiffFilePath(
  candidate: string,
  target: string,
  directory: string,
): boolean {
  if (!candidate || !target) return false;
  if (candidate === target) return true;
  return relativeDiffPath(candidate, directory) === relativeDiffPath(target, directory);
}

export function findMatchingDiffFile<T extends { path: string; repoRelativePath?: string }>(
  files: readonly T[],
  target: string,
  directory: string,
): T | undefined {
  if (!target) return undefined;
  const exact = files.find(file => file.path === target);
  if (exact) return exact;
  const normalizedTarget = relativeDiffPath(target, directory);
  return files.find(
    file =>
      relativeDiffPath(file.path, directory) === normalizedTarget ||
      (file.repoRelativePath !== undefined &&
        relativeDiffPath(file.repoRelativePath, directory) === normalizedTarget),
  );
}
