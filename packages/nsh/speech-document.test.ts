import type { TextViewDocument } from 'nsh/base';
import { expect, test } from 'vitest';
import { indexSpeechDocument } from './speech-document';

test('the marker spans formatting and selects the right occurrence of repeated text', () => {
  const markdown = 'Hello **world**.\n\nHello **world**.';
  const content = [
    { type: 'text' as const, text: 'Hello ' },
    { type: 'strong' as const, content: [{ type: 'text' as const, text: 'world' }] },
    { type: 'text' as const, text: '.' },
  ];
  const document: TextViewDocument = { blocks: [{ type: 'paragraph', content }, { type: 'paragraph', content: structuredClone(content) }] };
  const locate = indexSpeechDocument(document, markdown);
  const result = locate({ source: markdown, start: 10, end: 20 });
  expect(result?.blocks[0]).toEqual(document.blocks[0]);
  expect(result?.blocks[1]).toMatchObject({ content: [
    { type: 'custom' },
    { type: 'highlight', content: content.slice(0, 2) },
    { type: 'text', text: '.' },
  ] });
  expect(locate({ source: 'An unrelated summary', start: 0, end: 18 })).toBeUndefined();
});
