import { describe, expect, test } from 'vitest';
import type { Message } from './model';
import { nativeBodyRows } from './transcript-body-model';
import { searchableRowText, searchTranscriptRows, stepTranscriptSearchIndex } from './transcript-search';

function message(id: string, role: Message['role'], text: string, extra?: { ignored?: boolean; nativeType?: string; command?: string }): Message {
  return {
    id,
    role,
    text,
    content: [{
      id: `${id}:part`,
      type: 'text',
      text,
      ...(extra?.ignored ? { ignored: true } : {}),
    }],
    tools: [],
    cards: [],
    files: [],
    time: { created: 1 },
    ...(extra?.nativeType ? { projectionInfo: { nativeType: extra.nativeType, ...(extra.command ? { command: extra.command, exit: 0, output: { output: text } } : {}) } } : {}),
  };
}

describe('transcript search matches loaded native rows safely', () => {
  test('returns hits in chronological order while preserving inverted List rowIndex', () => {
    const older = message('u1', 'user', 'First needle in older turn');
    const middle = message('a1', 'assistant', 'Second needle and third NEEDLE here');
    const hidden = message('s1', 'user', 'Hidden needle', { nativeType: 'synthetic' });
    const ignored = message('a2', 'assistant', 'Ignored', undefined);
    ignored.content = [{ id: 'a2:ig', type: 'text', text: 'Ignored needle', ignored: true }, { id: 'a2:vis', type: 'text', text: 'Visible reply' }];
    // `<List inverted>` puts newest rows first (index 0 = newest).
    const rows = nativeBodyRows([older, middle, hidden, ignored]).slice().reverse();
    const hits = searchTranscriptRows(rows, 'needle');
    expect(hits).toEqual([
      { rowKey: 'u1', rowIndex: rows.findIndex(r => r.key === 'u1'), messageID: 'u1', occurrence: 0 },
      { rowKey: 'a1', rowIndex: rows.findIndex(r => r.key === 'a1'), messageID: 'a1', occurrence: 0 },
      { rowKey: 'a1', rowIndex: rows.findIndex(r => r.key === 'a1'), messageID: 'a1', occurrence: 1 },
    ]);
  });

  test('treats regex metacharacters literally and skips empty whitespace queries', () => {
    const msg = message('m1', 'assistant', 'Check a.b and [foo](bar)?');
    const rows = nativeBodyRows([msg]);
    expect(searchTranscriptRows(rows, '   ')).toEqual([]);
    expect(searchTranscriptRows(rows, '[foo](bar)?')).toHaveLength(1);
    expect(searchTranscriptRows(rows, 'axb')).toEqual([]);
    expect(searchableRowText(rows[0])).toContain('[foo](bar)?');
  });

  test('stepTranscriptSearchIndex wraps cleanly in both directions', () => {
    expect(stepTranscriptSearchIndex(0, 0, 1)).toBe(0);
    expect(stepTranscriptSearchIndex(0, 3, -1)).toBe(2);
    expect(stepTranscriptSearchIndex(2, 3, 1)).toBe(0);
    expect(stepTranscriptSearchIndex(1, 3, 1)).toBe(2);
  });
});
