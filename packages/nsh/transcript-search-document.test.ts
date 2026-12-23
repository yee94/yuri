import type { TextViewDocument, TextViewInline } from 'nsh/base';
import { describe, expect, test } from 'vitest';
import type { Message } from './model';
import { nativeBodyRows } from './transcript-body-model';
import {
  buildRowSearchHighlightMap,
  searchTranscriptDetailed,
} from './transcript-search';
import {
  countTextViewDocumentMatches,
  extractTextViewDocumentSearchSegments,
  highlightTextViewDocument,
  resolveTranscriptFindHighlightColors,
  splitPlainTextForSearch,
  TRANSCRIPT_FIND_ANCHOR,
} from './transcript-search-document';

function spellInlines(inlines: readonly TextViewInline[]): string {
  let out = '';
  for (const inline of inlines) {
    if (inline.type === 'text' || inline.type === 'keyboard') out += inline.text;
    else if (inline.type === 'code') out += inline.code;
    else if ('content' in inline && inline.content) out += spellInlines(inline.content);
  }
  return out;
}

function makeMessage(id: string, role: Message['role'], text: string): Message {
  return {
    id,
    role,
    text,
    content: [{ id: `${id}:p0`, type: 'text', text }],
    tools: [],
    cards: [],
    files: [],
    time: { created: 1 },
  };
}

describe('transcript-search-document', () => {
  const lightColors = resolveTranscriptFindHighlightColors(false);

  test('highlights matches across inline formatting and distinguishes active match with underline + anchor', () => {
    const untouched = { type: 'paragraph' as const, content: [{ type: 'text' as const, text: 'No match here.' }] };
    const matched = {
      type: 'paragraph' as const,
      content: [
        { type: 'text' as const, text: 'Hello ' },
        { type: 'strong' as const, content: [{ type: 'text' as const, text: 'world' }] },
        { type: 'text' as const, text: ' and HELLO world!' },
      ],
    };
    const doc: TextViewDocument = { blocks: [untouched, matched] };

    expect(countTextViewDocumentMatches(doc, 'hello world')).toBe(2);

    const res = highlightTextViewDocument(doc, 'hello world', {
      activeOccurrence: 1,
      colors: lightColors,
    });
    expect(res.matchCount).toBe(2);
    expect(res.hasActiveAnchor).toBe(true);
    // Untouched block retains exact object identity.
    expect(res.document.blocks[0]).toBe(untouched);
    expect(res.document.blocks[1]).not.toBe(matched);

    const p1 = res.document.blocks[1];
    expect(p1?.type).toBe('paragraph');
    if (p1?.type === 'paragraph') {
      // Plain text spelling is preserved 100% identically.
      expect(spellInlines(p1.content)).toBe('Hello world and HELLO world!');
      // First occurrence uses ordinary match highlight color.
      expect(p1.content[0]).toEqual({
        type: 'highlight',
        color: lightColors.match,
        content: [{ type: 'text', text: 'Hello ' }],
      });
      // Active occurrence (index 1) has an anchor right before an active-colored underlined highlight.
      const anchorIdx = p1.content.findIndex(
        node => node.type === 'custom' && node.name === TRANSCRIPT_FIND_ANCHOR,
      );
      expect(anchorIdx).toBeGreaterThan(0);
      expect(p1.content[anchorIdx + 1]).toEqual({
        type: 'highlight',
        color: lightColors.active,
        content: [{ type: 'underline', content: [{ type: 'text', text: 'HELLO world' }] }],
      });
    }
  });

  test('splits inline code leaves cleanly so only matched substring is highlighted', () => {
    const doc: TextViewDocument = {
      blocks: [
        {
          type: 'paragraph',
          content: [{ type: 'code', code: 'prefixNeedleSuffix' }],
        },
      ],
    };
    const res = highlightTextViewDocument(doc, 'needle', {
      activeOccurrence: 0,
      colors: lightColors,
    });
    expect(res.matchCount).toBe(1);
    expect(res.hasActiveAnchor).toBe(true);
    const p = res.document.blocks[0];
    expect(p?.type).toBe('paragraph');
    if (p?.type === 'paragraph') {
      expect(p.content).toEqual([
        { type: 'code', code: 'prefix' },
        { type: 'custom', name: TRANSCRIPT_FIND_ANCHOR },
        {
          type: 'highlight',
          color: lightColors.active,
          content: [{ type: 'underline', content: [{ type: 'text', text: 'Needle' }] }],
        },
        { type: 'code', code: 'Suffix' },
      ]);
      expect(spellInlines(p.content)).toBe('prefixNeedleSuffix');
    }
  });

  test.each([
    ['dark', true],
    ['light', false],
  ])('keeps matched inline code readable in %s mode: highlight never wraps a code/keyboard span (#269)', (_name, dark) => {
    const colors = resolveTranscriptFindHighlightColors(dark);
    const doc: TextViewDocument = {
      blocks: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'version ' },
            { type: 'code', code: 'v1.4.2' },
            { type: 'text', text: ' and ' },
            { type: 'keyboard', text: 'v1.4.2' },
          ],
        },
      ],
    };
    const res = highlightTextViewDocument(doc, 'v1.4.2', { activeOccurrence: 1, colors });
    expect(res.matchCount).toBe(2);
    const p = res.document.blocks[0];
    expect(p?.type).toBe('paragraph');
    if (p?.type !== 'paragraph') return;
    expect(spellInlines(p.content)).toBe('version v1.4.2 and v1.4.2');
    // Code/keyboard spans paint their own background over the highlight's and inherit its dark ink,
    // so a highlighted match must be plain text that shows the highlight background itself.
    const highlighted = p.content.filter(node => node.type === 'highlight');
    expect(highlighted).toEqual([
      { type: 'highlight', color: colors.match, content: [{ type: 'text', text: 'v1.4.2' }] },
      {
        type: 'highlight',
        color: colors.active,
        content: [{ type: 'underline', content: [{ type: 'text', text: 'v1.4.2' }] }],
      },
    ]);
    expect(p.content.some(node => node.type === 'code' || node.type === 'keyboard')).toBe(false);
  });

  test('populates codeBlock.content only for matching fenced code blocks while spelling exact code', () => {
    const cleanCode = { type: 'codeBlock' as const, language: 'ts', code: 'const x = 1;' };
    const matchedCode = { type: 'codeBlock' as const, language: 'ts', code: 'const needle = getNeedle();' };
    const doc: TextViewDocument = { blocks: [cleanCode, matchedCode] };

    expect(countTextViewDocumentMatches(doc, 'needle')).toBe(2);

    const res = highlightTextViewDocument(doc, 'needle', {
      activeOccurrence: 1,
      colors: lightColors,
    });
    expect(res.matchCount).toBe(2);
    expect(res.hasActiveAnchor).toBe(true);
    expect(res.document.blocks[0]).toBe(cleanCode);

    const cb = res.document.blocks[1];
    expect(cb?.type).toBe('codeBlock');
    if (cb?.type === 'codeBlock') {
      expect(cb.content).toBeDefined();
      // Critical NSH invariant: inline_text(content) must spell block.code verbatim.
      expect(spellInlines(cb.content!)).toBe(matchedCode.code);
      expect(cb.content!.some(n => n.type === 'custom' && n.name === TRANSCRIPT_FIND_ANCHOR)).toBe(true);
    }
  });

  test('matches inside tables, lists, details, and footnotes in reading order without bridging blocks', () => {
    const doc: TextViewDocument = {
      blocks: [
        { type: 'paragraph', content: [{ type: 'text', text: 'end' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'start' }] },
        {
          type: 'table',
          head: [{ content: [{ type: 'text', text: 'Needle Head' }] }],
          rows: [[{ content: [{ type: 'text', text: 'Needle Cell' }] }]],
        },
        {
          type: 'list',
          items: [{ children: [{ type: 'paragraph', content: [{ type: 'text', text: 'Needle Item' }] }] }],
        },
      ],
      footnotes: [
        {
          label: '1',
          index: 1,
          children: [{ type: 'paragraph', content: [{ type: 'text', text: 'Needle Footnote' }] }],
        },
      ],
    };

    // Never falsely spans across two separate paragraphs.
    expect(countTextViewDocumentMatches(doc, 'endstart')).toBe(0);
    expect(extractTextViewDocumentSearchSegments(doc)).toEqual([
      'end',
      'start',
      'Needle Head',
      'Needle Cell',
      'Needle Item',
      'Needle Footnote',
    ]);
    expect(countTextViewDocumentMatches(doc, 'needle')).toBe(4);
    const res = highlightTextViewDocument(doc, 'needle', { activeOccurrence: 3, colors: lightColors });
    expect(res.matchCount).toBe(4);
    expect(res.hasActiveAnchor).toBe(true);
  });

  test('splitPlainTextForSearch splits ordinary and active spans safely', () => {
    expect(splitPlainTextForSearch('Hello world', '   ')).toEqual({
      segments: null,
      matchCount: 0,
      hasActive: false,
    });
    const result = splitPlainTextForSearch('a [foo] b [FOO] c', '[foo]', 1);
    expect(result.matchCount).toBe(2);
    expect(result.hasActive).toBe(true);
    expect(result.segments).toEqual([
      { text: 'a ', matched: false, active: false, anchor: false },
      { text: '[foo]', matched: true, active: false, anchor: false },
      { text: ' b ', matched: false, active: false, anchor: false },
      { text: '[FOO]', matched: true, active: true, anchor: true },
      { text: ' c', matched: false, active: false, anchor: false },
    ]);
  });

  test('searchTranscriptDetailed + buildRowSearchHighlightMap produces sparse row highlights with part keys', () => {
    const u1 = makeMessage('u1', 'user', 'Find target in user turn');
    const a1 = makeMessage('a1', 'assistant', 'No match in this assistant message');
    const u2 = makeMessage('u2', 'user', 'Second target and third TARGET');
    const rows = nativeBodyRows([u1, a1, u2]);

    const hits = searchTranscriptDetailed(rows, 'target');
    expect(hits).toHaveLength(3);
    expect(hits[0]).toMatchObject({ rowKey: 'u1', messageID: 'u1', partKey: 'u1:u1:p0', partOccurrence: 0 });
    expect(hits[1]).toMatchObject({ rowKey: 'u2', messageID: 'u2', partKey: 'u2:u2:p0', partOccurrence: 0 });
    expect(hits[2]).toMatchObject({ rowKey: 'u2', messageID: 'u2', partKey: 'u2:u2:p0', partOccurrence: 1 });

    const map = buildRowSearchHighlightMap(hits, 'target', 2, 7);
    // Non-matching row a1 is absent from the sparse map.
    expect(map.has('a1')).toBe(false);
    expect(map.get('u1')).toEqual({ query: 'target', isActiveRow: false });
    expect(map.get('u2')).toMatchObject({
      query: 'target',
      isActiveRow: true,
      activePartKey: 'u2:u2:p0',
      activePartOccurrence: 1,
    });
  });
});
