import { record, unwrap, type ChatTarget } from './model';
import { query, sessionPath } from './runtime';
import type { ChangesRead, HistoricalChange } from './chat-changes-model';
import type { TurnRecord } from '../ui/src/components/chat/lib/turns/types';
import { buildWorkspaceRepoLabels, prefixWorkspaceFilePath, type TurnWorkspaceFileChange } from '../ui/src/components/chat/lib/turns/workspaceTurnChanges';
import { normalizeFilePath, toAbsoluteFilePath } from '../ui/src/lib/path-utils';

export type TurnChangeFile = HistoricalChange;
export const MOBILE_TURN_CHANGES_DISPLAY_LIMIT = 500;
export const MOBILE_TURN_CHANGES_AUTO_DIFF_LIMIT = 500;
export const turnChangesMessageID = (turn: TurnRecord) => turn.turnDiffFromMessageId ?? turn.userMessageId ?? turn.turnId;
export const turnChangesTotalCount = (turn: TurnRecord, loadedCount = 0) => Math.max(turn.turnDiffFileCount ?? 0, turn.turnDiffFiles?.length ?? 0, turn.diffStats?.files ?? 0, turn.changedFiles?.length ?? 0, loadedCount);
export const turnChangesSignature = (turn: TurnRecord) => JSON.stringify([turnChangesMessageID(turn), turn.turnDiffSignature, turn.turnDiffFileCount, turn.diffStats?.files, turn.changedFiles?.length]);
/** Settled turn diffs are immutable for this key, matching Web's `staleTime: Infinity` turn query. */
export const turnChangesCacheKey = (turn: TurnRecord) => JSON.stringify([turn.turnDiffFromMessageId ? 'from' : 'message', turnChangesSignature(turn)]);
export const workspaceTurnChange = (file: TurnWorkspaceFileChange): TurnChangeFile => ({ ...file, path: file.file });

export function turnChangeRows(turn: TurnRecord, directory: string, directories: readonly string[], primary?: readonly TurnChangeFile[], options?: { limit?: number }) {
  const limit = options?.limit !== undefined && options.limit >= 0 ? options.limit : undefined;
  const secondary = new Map((turn.turnWorkspaceChanges ?? []).map(f => [f.file, f])), root = normalizeFilePath(directory);
  const labels = directories.length > 1 ? buildWorkspaceRepoLabels([root, ...directories]) : undefined;
  if (!primary) {
    if (turn.turnDiffFiles) {
      const source = limit !== undefined && turn.turnDiffFiles.length > limit ? turn.turnDiffFiles.slice(0, limit) : turn.turnDiffFiles;
      return source.map(path => secondary.has(path) ? workspaceTurnChange(secondary.get(path)!) : { path });
    }
    const summary = record(turn.userMessage?.info.summary).diffs, originalPaths = new Map<string, string>();
    if (labels && secondary.size && Array.isArray(summary)) for (const e of summary) { const o = record(e).file; if (typeof o === 'string') originalPaths.set(prefixWorkspaceFilePath(o, root, labels), o); }
    const changed = turn.changedFiles ?? [];
    const source = limit !== undefined && changed.length > limit ? changed.slice(0, limit) : changed;
    return source.map(f => secondary.has(f.file) ? workspaceTurnChange(secondary.get(f.file)!) : { ...f, path: f.file, repoRelativePath: originalPaths.get(f.file) ?? f.file, repoDirectory: directory });
  }
  const hasSecondary = Boolean(turn.turnWorkspaceChanges?.length);
  if (!hasSecondary && limit !== undefined && primary.length > limit) {
    return primary.slice(0, limit).map(f => ({ ...f, path: labels ? prefixWorkspaceFilePath(f.path, root, labels) : f.path, repoRelativePath: f.path, repoDirectory: directory }));
  }
  const seen = hasSecondary ? new Set(primary.map(f => toAbsoluteFilePath(root, f.path))) : undefined;
  const merged = [
    ...primary.map(f => ({ ...f, path: labels ? prefixWorkspaceFilePath(f.path, root, labels) : f.path, repoRelativePath: f.path, repoDirectory: directory })),
    ...(seen ? (turn.turnWorkspaceChanges ?? []).filter(f => !seen.has(f.absolutePath)).map(workspaceTurnChange) : []),
  ].sort((a, b) => a.path.localeCompare(b.path));
  return limit !== undefined && merged.length > limit ? merged.slice(0, limit) : merged;
}

export function needsTurnChangesRead(turn: TurnRecord) {
  if (!turn.turnDiffFromMessageId) return !!turn.diffStats?.hasDiffs && !turn.changedFiles?.length;
  const secondary = new Set(turn.turnWorkspaceChanges?.map(f => f.file));
  return turn.turnDiffFiles?.some(f => !secondary.has(f)) === true;
}

const VALID_STATUSES = new Set(['added', 'deleted', 'modified', 'renamed']);
export async function readTurnChanges(read: ChangesRead, target: ChatTarget, turn: TurnRecord): Promise<TurnChangeFile[]> {
  const dir = query(target.directory);
  // NSH uses the same Host proxy contract as the Web client, through its scoped native transport.
  const rows = turn.turnDiffFromMessageId
    ? unwrap(await read(`${sessionPath(target.id, 'diff')}?${dir}&from=${encodeURIComponent(turn.turnDiffFromMessageId)}`))
    : record(await read(`/api/yuri/sessions/${encodeURIComponent(target.id)}/changes?${dir}&messageID=${encodeURIComponent(turnChangesMessageID(turn))}`)).files;
  if (!Array.isArray(rows)) throw new Error('Invalid turn changes');
  return rows.map(value => {
    const f = record(value);
    if (typeof f.file !== 'string' || !f.file.trim()) throw new Error('Invalid turn change file');
    return {
      path: f.file, additions: typeof f.additions === 'number' && Number.isFinite(f.additions) ? f.additions : 0, deletions: typeof f.deletions === 'number' && Number.isFinite(f.deletions) ? f.deletions : 0,
      ...(VALID_STATUSES.has(String(f.status)) ? { status: f.status as TurnChangeFile['status'] } : {}),
      ...(typeof f.patch === 'string' ? { patch: f.patch } : {}), ...(typeof f.before === 'string' ? { before: f.before } : {}),
      ...(typeof f.after === 'string' ? { after: f.after } : {}), ...(f.isBinary === true ? { isBinary: true } : {}),
    };
  });
}
