import { filterVisibleParts } from '../ui/src/components/chat/message/partUtils';
import { normalizeUserDisplayParts } from '../ui/src/components/chat/message/normalizeUserDisplayParts';
import { nativeMessageEntry, type NativeBodyRow } from './transcript-body-model';

export interface TranscriptSearchHit {
  rowKey: string;
  rowIndex: number;
  messageID: string;
  occurrence: number;
}

function literalSearchPattern(query: string): RegExp {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
}

function searchableMessageText(message: NativeBodyRow['messages'][number]): string {
  if (message.role === 'compaction') return '';
  const entry = nativeMessageEntry(message);
  const rawParts = entry.info.role === 'user' ? normalizeUserDisplayParts(entry.parts) : entry.parts;
  const parts = filterVisibleParts(rawParts);
  const chunks: string[] = [];
  for (const part of parts) {
    if (part.type !== 'text' || part.ignored) continue;
    if (typeof part.text === 'string' && part.text) chunks.push(part.text);
    const shell = (part as { shellAction?: { command?: string; output?: string } }).shellAction;
    if (shell?.command && shell.command !== part.text) chunks.push(shell.command);
    if (shell?.output) chunks.push(shell.output);
  }
  return chunks.join('\n');
}

/** Visible searchable text of a rendered transcript row. */
export function searchableRowText(row: NativeBodyRow): string {
  return row.messages.map(searchableMessageText).filter(Boolean).join('\n');
}

/**
 * Scan inverted `<List>` rows (`index 0` = newest) in chronological reading order
 * so `1 / N` starts at the oldest loaded hit while preserving `rowIndex` for `scrollToIndex`.
 */
export function searchTranscriptRows(rows: readonly NativeBodyRow[], query: string): TranscriptSearchHit[] {
  if (!query.trim()) return [];
  const pattern = literalSearchPattern(query);
  const hits: TranscriptSearchHit[] = [];
  for (let rowIndex = rows.length - 1; rowIndex >= 0; rowIndex -= 1) {
    const row = rows[rowIndex];
    for (const message of row.messages) {
      const text = searchableMessageText(message);
      if (!text) continue;
      pattern.lastIndex = 0;
      let occurrence = 0;
      while (pattern.exec(text) !== null) {
        hits.push({ rowKey: row.key, rowIndex, messageID: message.id, occurrence: occurrence++ });
      }
    }
  }
  return hits;
}

export function stepTranscriptSearchIndex(current: number, total: number, delta: -1 | 1): number {
  if (total <= 0) return 0;
  const bounded = Math.min(Math.max(0, current), total - 1);
  return (bounded + delta + total) % total;
}
