import type { TextViewBlock, TextViewDocument, TextViewInline } from 'nsh/base';
import { nativeSpokenText, normalizeSpeechText, type SpeechPassage } from './speech-core';

export const speechAnchor = 'yuri-speech-anchor';

/** Index the text that TextView actually paints, skipping non-spoken media and fences. */
export function indexSpeechDocument(document: TextViewDocument, markdown: string) {
  const points: { inline: TextViewInline; offset: number; end: number }[] = [];
  let rendered = '';
  function readInline(inlines: TextViewInline[]) {
    for (const inline of inlines) {
      if ('content' in inline && inline.content) { readInline(inline.content); continue; }
      const value = inline.type === 'text' || inline.type === 'keyboard' ? inline.text : inline.type === 'code' ? inline.code : '';
      const omissions = [...value.matchAll(/https?:\/\/[^\s]+|(?:^|\s)\/(?:[\w.-]+\/)*[\w.-]+/g)];
      let omission = 0;
      let offset = 0;
      for (const character of value) {
        const skipped = omissions[omission];
        if (skipped && offset >= skipped.index! + skipped[0].length) omission++;
        const hidden = omissions[omission];
        if (hidden && offset >= hidden.index!) { offset += character.length; continue; }
        const normalized = normalizeSpeechText(character);
        for (let i = 0; i < normalized.length; i++) points.push({ inline, offset, end: offset + character.length });
        rendered += normalized;
        offset += character.length;
      }
    }
  }
  function readBlocks(blocks: TextViewBlock[]) {
    for (const block of blocks) {
      if ('content' in block && block.content) readInline(block.content);
      if (block.type === 'details') readInline(block.summary);
      if ('children' in block && block.children) readBlocks(block.children);
      if (block.type === 'list') block.items.forEach(item => readBlocks(item.children));
      if (block.type === 'table') [block.head, ...(block.rows ?? [])].forEach(row => row.forEach(cell => readInline(cell.content)));
    }
  }
  readBlocks(document.blocks);
  document.footnotes?.forEach(note => readBlocks(note.children));
  const spokenMarkdown = normalizeSpeechText(nativeSpokenText(markdown));
  let source: string | undefined, partStart = -1;
  return (passage: SpeechPassage): TextViewDocument | undefined => {
    if (!spokenMarkdown) return;
    if (passage.source !== source) {
      source = passage.source;
      const offset = source.indexOf(markdown);
      partStart = offset <= 0 ? offset : normalizeSpeechText(nativeSpokenText(source.slice(0, offset))).length;
    }
    if (partStart < 0) return;
    const start = Math.max(0, passage.start - partStart);
    const end = Math.min(spokenMarkdown.length, passage.end - partStart);
    if (start >= end) return;
    const needle = spokenMarkdown.slice(start, end);
    // Prefer the exact prefix so repeated phrases select the current occurrence.
    let match = rendered.startsWith(spokenMarkdown.slice(0, end)) ? start : -1;
    if (match < 0) {
      let preceding = 0;
      for (let index = spokenMarkdown.indexOf(needle); index >= 0 && index < start; index = spokenMarkdown.indexOf(needle, index + needle.length)) preceding++;
      match = rendered.indexOf(needle);
      while (preceding-- > 0 && match >= 0) match = rendered.indexOf(needle, match + needle.length);
    }
    if (match < 0) return;
    const firstInline = points[match].inline, lastInline = points[match + needle.length - 1].inline;
    const spans = new Map<TextViewInline, { start: number; end: number }>();
    for (const point of points.slice(match, match + needle.length)) {
      const span = spans.get(point.inline);
      if (span) span.end = point.end;
      else spans.set(point.inline, { start: point.offset, end: point.end });
    }
    let anchored = false;
    type Marker = Extract<TextViewInline, { type: 'highlight' }>;
    const generated = new Set<TextViewInline>();
    function highlight(content: TextViewInline[]): Marker {
      const marker = { type: 'highlight' as const, content };
      generated.add(marker);
      return marker;
    }
    const isMarker = (inline: TextViewInline): inline is Marker => generated.has(inline);
    const isAnchor = (inline: TextViewInline) => inline.type === 'custom' && inline.name === speechAnchor;
    function mark(inlines: TextViewInline[]): TextViewInline[] {
      const marked = inlines.flatMap((inline): TextViewInline[] => {
        const span = spans.get(inline);
        if (span) {
          const anchor: TextViewInline[] = anchored ? [] : [{ type: 'custom', name: speechAnchor }];
          anchored = true;
          if (inline.type !== 'text') return [...anchor, highlight([inline])];
          const start = inline === firstInline ? span.start : 0;
          const end = inline === lastInline ? span.end + (inline.text.slice(span.end).match(/^[。！？.!?；;，,、：:”’"')\]]*/u)?.[0].length ?? 0) : inline.text.length;
          const before = inline.text.slice(0, start), after = inline.text.slice(end);
          return [
            ...(before ? [{ type: 'text' as const, text: before }] : []), ...anchor,
            highlight([{ type: 'text', text: inline.text.slice(start, end) }]),
            ...(after ? [{ type: 'text' as const, text: after }] : []),
          ];
        }
        if (!('content' in inline) || !inline.content) return [inline];
        const content = mark(inline.content);
        if (content.some(isMarker) && content.every(child => isMarker(child) || isAnchor(child))) {
          return [...content.filter(isAnchor), highlight([{ ...inline, content: content.filter(isMarker).flatMap(child => child.content) }])];
        }
        return [{ ...inline, content }];
      });
      const merged: TextViewInline[] = [];
      for (const inline of marked) {
        const previous = merged[merged.length - 1];
        if (previous && isMarker(previous) && isMarker(inline)) previous.content.push(...inline.content);
        else merged.push(inline);
      }
      return merged;
    }
    function paint(blocks: TextViewBlock[]): TextViewBlock[] {
      return blocks.map(block => {
        switch (block.type) {
          case 'heading': case 'paragraph': return { ...block, content: mark(block.content) };
          case 'details': return { ...block, summary: mark(block.summary), children: paint(block.children) };
          case 'blockquote': return { ...block, children: paint(block.children) };
          case 'list': return { ...block, items: block.items.map(item => ({ ...item, children: paint(item.children) })) };
          case 'table': {
            const row = (cells: typeof block.head) => cells.map(cell => ({ ...cell, content: mark(cell.content) }));
            return { ...block, head: row(block.head), rows: block.rows?.map(row) };
          }
          case 'custom': return { ...block, content: block.content && mark(block.content), children: block.children && paint(block.children) };
          default: return block;
        }
      });
    }
    return { blocks: paint(document.blocks), footnotes: document.footnotes?.map(note => ({ ...note, children: paint(note.children) })) };
  };
}
