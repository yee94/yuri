import { relative, resolve } from 'pathe';
import type { Message, Part } from '@/lib/opencode/v2-types';
import type { TranscriptTransportPage } from '@/sync/transcript-repository';
import type { PermissionRequest } from '@/types/permission';
import type { AntigravitySnapshot, AntigravityTurn } from './api';

type Block = AntigravityTurn['blocks'][number];
const toolNames: Record<string, string> = {
  read: 'read', edit: 'edit', search: 'grep', execute: 'bash', fetch: 'webfetch',
};

function workspaceFile(directory: string, path: string): string | null {
  const file = relative(directory, resolve(directory, path));
  return file && file !== '..' && !file.startsWith('../') && !/^[a-z]:|^[\\/]|[\r\n\t\0]/i.test(file) ? file : null;
}

function fullFilePatch(file: string, before: string, after: string): string {
  const lines = (text: string) => text ? text.replace(/\n$/, '').split('\n') : [];
  const oldLines = lines(before);
  const newLines = lines(after);
  const body = (text: string, content: string[], marker: string) => [
    ...content.map((line) => marker + line),
    ...(text && !text.endsWith('\n') ? ['\\ No newline at end of file'] : []),
  ];
  return [`--- a/${file}`, `+++ b/${file}`, `@@ -${oldLines.length ? 1 : 0},${oldLines.length} +${newLines.length ? 1 : 0},${newLines.length} @@`,
    ...body(before, oldLines, '-'), ...body(after, newLines, '+'), ''].join('\n');
}

function toolPart(block: Block, message: Message, settled: boolean): Part {
  const id = `${message.id}:${block.id}`;
  const files = block.content?.flatMap((entry) => {
    if (entry.type !== 'diff' || entry.oldText === entry.newText) return [];
    const file = workspaceFile(message.path?.cwd ?? '', entry.path);
    return file ? [{ file, patch: fullFilePatch(file, entry.oldText ?? '', entry.newText ?? '') }] : [];
  }) ?? [];
  const tool = files.length > 1 ? 'apply_patch' : files.length ? 'edit' : toolNames[block.toolKind ?? ''] ?? 'acp';
  const output = block.content?.flatMap((entry) => entry.type === 'text' ? [entry.text] : []).join('\n');
  const status = block.status === 'completed' ? 'completed'
    : block.status === 'failed' || settled ? 'error' : block.status === 'pending' ? 'pending' : 'running';
  return {
    id, sessionID: message.sessionID, messageID: message.id, type: 'tool', tool, callID: id,
    state: {
      status, title: block.title, input: files.length ? { filePath: files[0].file } : {}, output,
      ...(files.length ? { metadata: { files } } : {}),
    },
  };
}

export function projectAntigravityTranscript(snapshot: AntigravitySnapshot): TranscriptTransportPage {
  const session = snapshot.session;
  return {
    cursor: snapshot.nextCursor === null ? undefined : String(snapshot.nextCursor),
    complete: snapshot.nextCursor === null,
    turnCount: snapshot.turns.length,
    records: snapshot.turns.flatMap<TranscriptTransportPage['records'][number]>((turn) => {
      // Repository page merges sort by message identity. Keep the database's
      // turn order in the prefix and the receipt ID stable within that order.
      const prefix = `agy-msg-${String(turn.sequence ?? 0).padStart(16, '0')}-${turn.id}`;
      const settled = turn.status !== 'running';
      const created = turn.created ?? session.time.created;
      const user: Message = {
        id: `${prefix}-0`, sessionID: session.id, role: 'user', time: { created },
        agent: 'Antigravity', ...(turn.modelId ? { model: { providerID: 'antigravity', modelID: turn.modelId } } : {}),
      };
      const textPart = { id: `${user.id}:text`, messageID: user.id, sessionID: session.id, type: 'text' as const, text: turn.prompt };
      if (turn.mode === 'shell') {
        const shell = turn.blocks.find((block) => block.kind === 'shell');
        return [{ info: user, parts: [{ ...textPart, text: `!${turn.prompt}`, shellAction: {
          command: turn.prompt, output: shell?.text ?? '',
          status: turn.status === 'failed' ? 'error' : turn.status,
          exitCode: shell?.exitCode, signal: shell?.signal, truncated: shell?.truncated,
        } }] }];
      }
      const assistant: Message = {
        id: `${prefix}-1`, sessionID: session.id, role: 'assistant', parentID: user.id,
        agent: 'Antigravity', ...(turn.modelId ? { providerID: 'antigravity', modelID: turn.modelId } : {}),
        time: { created, ...(settled ? { completed: turn.completed ?? created } : {}) },
        path: { cwd: session.directory, root: session.directory },
        ...(turn.status === 'completed' ? { finish: 'stop' } : {}),
        ...(turn.status === 'cancelled' || turn.status === 'interrupted' ? { error: { name: 'MessageAbortedError' } } : {}),
        ...(turn.status === 'failed' ? { error: { name: 'UnknownError' } } : {}),
      };
      if (turn.prompt.trim() === '/compact') {
        return [{ info: { ...assistant, clientRole: 'compaction', parentID: undefined }, parts: [{
          id: `${assistant.id}:compaction`, messageID: assistant.id, sessionID: session.id, type: 'compaction',
          status: turn.status === 'running' || turn.status === 'completed' ? turn.status : 'failed', reason: 'manual',
          summary: turn.blocks.filter((block) => block.kind === 'text').map((block) => block.text ?? '').join('\n') || undefined,
        }] }];
      }
      const parts: Part[] = turn.blocks.flatMap((block): Part[] => {
        if (block.kind === 'tool') return [toolPart(block, assistant, settled)];
        if (block.kind === 'shell') return [];
        return [{ id: `${assistant.id}:${block.id}`, sessionID: session.id, messageID: assistant.id,
          type: block.kind === 'thought' ? 'reasoning' : 'text', text: block.text ?? '' }];
      });
      return [{ info: user, parts: [textPart] }, { info: assistant, parts }];
    }),
  };
}

export function projectAntigravityPermissions(snapshot: AntigravitySnapshot | undefined): PermissionRequest[] {
  if (snapshot?.phase !== 'running') return [];
  return snapshot.permissions.map((permission) => ({
    id: permission.id, sessionID: snapshot.session.id, permission: permission.title,
    patterns: [], metadata: {}, always: [],
    responses: permission.options.flatMap(({ kind }) => kind === 'allow_once' ? ['once'] : kind === 'reject_once' ? ['reject'] : []),
  }));
}
