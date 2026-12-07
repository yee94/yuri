import { filterVisibleParts } from '../ui/src/components/chat/message/partUtils';
import { normalizeUserDisplayParts } from '../ui/src/components/chat/message/normalizeUserDisplayParts';
import { nativeMessageEntry, type NativeBodyRow } from './transcript-body-model';

export interface TranscriptSearchHit { rowKey: string; rowIndex: number; messageID: string; occurrence: number; }

function searchableMessageText(message: NativeBodyRow['messages'][number]): string {
  if (message.role === 'compaction') return '';
  const entry = nativeMessageEntry(message), parts = filterVisibleParts(entry.info.role === 'user' ? normalizeUserDisplayParts(entry.parts) : entry.parts);
  return parts.flatMap(p => {
    if (p.type !== 'text' || p.ignored) return [];
    const shell = (p as { shellAction?: { command?: string; output?: string } }).shellAction;
    return [typeof p.text === 'string' && p.text, shell?.command && shell.command !== p.text && shell.command, shell?.output].filter(Boolean) as string[];
  }).join('\n');
}

/** Visible searchable text of a rendered transcript row. */
export const searchableRowText = (row: NativeBodyRow): string => row.messages.map(searchableMessageText).filter(Boolean).join('\n');

/**
 * Scan forward List rows in reading order, using their native indices for `scrollToIndex`.
 */
export function searchTranscriptRows(rows: readonly NativeBodyRow[], query: string): TranscriptSearchHit[] {
  if (!query.trim()) return [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu'), hits: TranscriptSearchHit[] = [];
  rows.forEach((row, rowIndex) => {
    for (const message of row.messages) {
      const text = searchableMessageText(message);
      if (!text) continue;
      pattern.lastIndex = 0;
      for (let occurrence = 0; pattern.exec(text) !== null; occurrence++) hits.push({ rowKey: row.key, rowIndex, messageID: message.id, occurrence });
    }
  });
  return hits;
}

export const stepTranscriptSearchIndex = (current: number, total: number, delta: -1 | 1): number =>
  total <= 0 ? 0 : (Math.min(Math.max(0, current), total - 1) + delta + total) % total;
