import { record, unwrap, type ChatTarget } from './model';
import { query, sessionPath } from './runtime';
import type { ChangesRead, HistoricalChange } from './chat-changes-model';
import type { TurnRecord } from '../ui/src/components/chat/lib/turns/types';
import { buildWorkspaceRepoLabels, prefixWorkspaceFilePath, type TurnWorkspaceFileChange } from '../ui/src/components/chat/lib/turns/workspaceTurnChanges';
import { normalizeFilePath, toAbsoluteFilePath } from '../ui/src/lib/path-utils';

export type TurnChangeFile = HistoricalChange;

export function turnChangesMessageID(turn: TurnRecord) {
  return turn.turnDiffFromMessageId ?? turn.userMessageId ?? turn.turnId;
}

export function turnChangesSignature(turn: TurnRecord) {
  return JSON.stringify([turnChangesMessageID(turn), turn.turnDiffSignature, turn.diffStats?.files, turn.changedFiles?.length]);
}

/** Settled turn diffs are immutable for this key, matching Web's `staleTime: Infinity` turn query. */
export function turnChangesCacheKey(turn: TurnRecord) {
  return JSON.stringify([turn.turnDiffFromMessageId ? 'from' : 'message', turnChangesSignature(turn)]);
}

export function workspaceTurnChange(file: TurnWorkspaceFileChange): TurnChangeFile {
  return { ...file, path: file.file };
}

export function turnChangeRows(turn: TurnRecord, directory: string, directories: readonly string[], primary?: readonly TurnChangeFile[]) {
  const secondary = new Map((turn.turnWorkspaceChanges ?? []).map(file => [file.file, file]));
  const root = normalizeFilePath(directory);
  const labels = directories.length > 1 ? buildWorkspaceRepoLabels([root, ...directories]) : undefined;
  if (!primary) {
    if (turn.turnDiffFiles) return turn.turnDiffFiles.map(path => secondary.has(path) ? workspaceTurnChange(secondary.get(path)!) : { path });
    const summary = record(turn.userMessage?.info.summary).diffs;
    const originalPaths = new Map<string, string>();
    if (labels && secondary.size && Array.isArray(summary)) {
      for (const entry of summary) {
        const original = record(entry).file;
        if (typeof original === 'string') originalPaths.set(prefixWorkspaceFilePath(original, root, labels), original);
      }
    }
    return (turn.changedFiles ?? []).map(file => secondary.has(file.file) ? workspaceTurnChange(secondary.get(file.file)!) : {
      ...file, path: file.file, repoRelativePath: originalPaths.get(file.file) ?? file.file, repoDirectory: directory,
    });
  }
  const seen = new Set(primary.map(file => toAbsoluteFilePath(root, file.path)));
  return [
    ...primary.map(file => ({ ...file, path: labels ? prefixWorkspaceFilePath(file.path, root, labels) : file.path, repoRelativePath: file.path, repoDirectory: directory })),
    ...(turn.turnWorkspaceChanges ?? []).filter(file => !seen.has(file.absolutePath)).map(workspaceTurnChange),
  ].sort((a, b) => a.path.localeCompare(b.path));
}

export function needsTurnChangesRead(turn: TurnRecord) {
  if (!turn.turnDiffFromMessageId) return !!turn.diffStats?.hasDiffs && !turn.changedFiles?.length;
  const secondary = new Set(turn.turnWorkspaceChanges?.map(file => file.file));
  return turn.turnDiffFiles?.some(file => !secondary.has(file)) === true;
}

export async function readTurnChanges(read: ChangesRead, target: ChatTarget, turn: TurnRecord): Promise<TurnChangeFile[]> {
  const directory = query(target.directory);
  // NSH uses the same Host proxy contract as the Web client, through its scoped native transport.
  const rows = turn.turnDiffFromMessageId
    ? unwrap(await read(`${sessionPath(target.id, 'diff')}?${directory}&from=${encodeURIComponent(turn.turnDiffFromMessageId)}`))
    : record(await read(`/api/yuri/sessions/${encodeURIComponent(target.id)}/changes?${directory}&messageID=${encodeURIComponent(turnChangesMessageID(turn))}`)).files;
  if (!Array.isArray(rows)) throw new Error('Invalid turn changes');
  return rows.map(value => {
    const file = record(value);
    if (typeof file.file !== 'string' || !file.file.trim()) throw new Error('Invalid turn change file');
    const status = file.status;
    return { path: file.file, additions: typeof file.additions === 'number' && Number.isFinite(file.additions) ? file.additions : 0,
      deletions: typeof file.deletions === 'number' && Number.isFinite(file.deletions) ? file.deletions : 0,
      ...(status === 'added' || status === 'deleted' || status === 'modified' || status === 'renamed' ? { status } : {}),
      ...(typeof file.patch === 'string' ? { patch: file.patch } : {}), ...(typeof file.before === 'string' ? { before: file.before } : {}),
      ...(typeof file.after === 'string' ? { after: file.after } : {}), ...(file.isBinary === true ? { isBinary: true } : {}) };
  });
}
