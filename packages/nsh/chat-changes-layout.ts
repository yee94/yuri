import type { DiffLayout } from 'nsh/base';
import type { ChangesSnapshot, ChangesSource, HistoricalChange } from './chat-changes-model';

export type NativeDiffLayoutPreference = 'dynamic' | 'inline' | 'side-by-side';
/** Validation only. Unknown/invalid settings are not a confirmed default. */
export const nativeDiffLayoutPreference = (value: unknown): NativeDiffLayoutPreference | null => value === 'dynamic' || value === 'inline' || value === 'side-by-side' ? value : null;

/** Web DiffView getLayoutForFile uses the viewport (not panel width), with a 1100pt threshold. */
export function nativeDiffLayout(preference: unknown, viewportWidth: number, isNew: boolean): DiffLayout {
  const v = nativeDiffLayoutPreference(preference);
  return v === 'side-by-side' || (v === 'dynamic' && !isNew && Number.isFinite(viewportWidth) && viewportWidth >= 1100) ? 'split' : 'unified';
}

/** Selected file metadata only; historical layout never consults current Git. */
export function nativeDiffIsNew(source: ChangesSource, snapshot: ChangesSnapshot | null, path: string, diff: HistoricalChange | null) {
  if (source.kind === 'workspace') {
    const f = snapshot?.files.find(i => i.path === path);
    return !!f && ['A', '?'].some(c => f.index === c || f.working_dir === c);
  }
  const f = source.files.find(i => i.path === path), status = f?.status ?? diff?.status;
  // Same added-file marker as Web createToolPatchTurnDiffs. Empty old text alone is not status authority.
  return status !== undefined ? status === 'added' : /^---\s+\/dev\/null(?:\s|$)/m.test(diff?.patch ?? f?.patch ?? '');
}
