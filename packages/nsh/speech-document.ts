import type { TextViewBlock, TextViewDocument, TextViewInline } from 'nsh/base';
import { nativeSpokenText, normalizeSpeechText, type SpeechPassage } from './speech-core';

export const speechAnchor = 'yuri-speech-anchor';

/** Index the text that TextView actually paints, skipping non-spoken media and fences. */
export function indexSpeechDocument(document: TextViewDocument, markdown: string) {
  const points: { inline: TextViewInline; offset: number; end: number }[] = [];
  let rendered = '';
  const readInline = (inlines: TextViewInline[]) => {
    for (const inline of inlines) {
      if ('content' in inline && inline.content) { readInline(inline.content); continue; }
      const value = inline.type === 'text' || inline.type === 'keyboard' ? inline.text : inline.type === 'code' ? inline.code : '';
      const omissions = [...value.matchAll(/https?:\/\/[^\s]+|(?:^|\s)\/(?:[\w.-]+\/)*[\w.-]+/g)];
      let omission = 0, offset = 0;
      for (const ch of value) {
        if (omissions[omission] && offset >= omissions[omission].index! + omissions[omission][0].length) omission++;
        if (omissions[omission] && offset >= omissions[omission].index!) { offset += ch.length; continue; }
        const norm = normalizeSpeechText(ch);
        for (let i = 0; i < norm.length; i++) points.push({ inline, offset, end: offset + ch.length });
        rendered += norm; offset += ch.length;
      }
    }
  };
  const readBlocks = (blocks: TextViewBlock[]) => {
    for (const b of blocks) {
      if ('content' in b && b.content) readInline(b.content);
      if (b.type === 'details') readInline(b.summary);
      if ('children' in b && b.children) readBlocks(b.children);
      if (b.type === 'list') b.items.forEach(item => readBlocks(item.children));
      if (b.type === 'table') [b.head, ...(b.rows ?? [])].forEach(row => row.forEach(cell => readInline(cell.content)));
    }
  };
  readBlocks(document.blocks);
  document.footnotes?.forEach(note => readBlocks(note.children));
  const spokenMarkdown = normalizeSpeechText(nativeSpokenText(markdown));
  let source: string | undefined, partStart = -1;

  return (passage: SpeechPassage): TextViewDocument | undefined => {
    if (!spokenMarkdown) return;
    if (passage.source !== source) {
      source = passage.source; const off = source.indexOf(markdown);
      partStart = off <= 0 ? off : normalizeSpeechText(nativeSpokenText(source.slice(0, off))).length;
    }
    const start = Math.max(0, passage.start - partStart), end = Math.min(spokenMarkdown.length, passage.end - partStart);
    if (partStart < 0 || start >= end) return;
    const needle = spokenMarkdown.slice(start, end);
    // Prefer the exact prefix so repeated phrases select the current occurrence.
    let match = rendered.startsWith(spokenMarkdown.slice(0, end)) ? start : -1;
    if (match < 0) {
      let preceding = 0;
      for (let i = spokenMarkdown.indexOf(needle); i >= 0 && i < start; i = spokenMarkdown.indexOf(needle, i + needle.length)) preceding++;
      match = rendered.indexOf(needle);
      while (preceding-- > 0 && match >= 0) match = rendered.indexOf(needle, match + needle.length);
    }
    if (match < 0) return;
    const firstInline = points[match].inline, lastInline = points[match + needle.length - 1].inline;
    const spans = new Map<TextViewInline, { start: number; end: number }>();
    for (const pt of points.slice(match, match + needle.length)) {
      const span = spans.get(pt.inline);
      if (span) span.end = pt.end; else spans.set(pt.inline, { start: pt.offset, end: pt.end });
    }
    type Marker = Extract<TextViewInline, { type: 'highlight' }>;
    let anchored = false;
    const generated = new Set<TextViewInline>();
    const highlight = (content: TextViewInline[]): Marker => { const m = { type: 'highlight' as const, content }; generated.add(m); return m; };
    const isMarker = (i: TextViewInline): i is Marker => generated.has(i), isAnchor = (i: TextViewInline) => i.type === 'custom' && i.name === speechAnchor;
    const mark = (inlines: TextViewInline[]): TextViewInline[] => {
      const marked = inlines.flatMap((inline): TextViewInline[] => {
        const span = spans.get(inline);
        if (span) {
          const anchor: TextViewInline[] = anchored ? [] : [{ type: 'custom', name: speechAnchor }]; anchored = true;
          if (inline.type !== 'text') return [...anchor, highlight([inline])];
          const s = inline === firstInline ? span.start : 0;
          const e = inline === lastInline ? span.end + (inline.text.slice(span.end).match(/^[。！？.!?；;，,、：:”’"')\]]*/u)?.[0].length ?? 0) : inline.text.length;
          const before = inline.text.slice(0, s), after = inline.text.slice(e);
          return [...(before ? [{ type: 'text' as const, text: before }] : []), ...anchor, highlight([{ type: 'text', text: inline.text.slice(s, e) }]), ...(after ? [{ type: 'text' as const, text: after }] : [])];
        }
        if (!('content' in inline) || !inline.content) return [inline];
        const content = mark(inline.content);
        return content.some(isMarker) && content.every(c => isMarker(c) || isAnchor(c))
          ? [...content.filter(isAnchor), highlight([{ ...inline, content: content.filter(isMarker).flatMap(c => c.content) }])] : [{ ...inline, content }];
      });
      const merged: TextViewInline[] = [];
      for (const inline of marked) { const prev = merged.at(-1); if (prev && isMarker(prev) && isMarker(inline)) prev.content.push(...inline.content); else merged.push(inline); }
      return merged;
    };
    const paint = (blocks: TextViewBlock[]): TextViewBlock[] => blocks.map(b =>
      b.type === 'heading' || b.type === 'paragraph' ? { ...b, content: mark(b.content) }
        : b.type === 'details' ? { ...b, summary: mark(b.summary), children: paint(b.children) }
        : b.type === 'blockquote' ? { ...b, children: paint(b.children) }
        : b.type === 'list' ? { ...b, items: b.items.map(item => ({ ...item, children: paint(item.children) })) }
        : b.type === 'table' ? { ...b, head: b.head.map(c => ({ ...c, content: mark(c.content) })), rows: b.rows?.map(r => r.map(c => ({ ...c, content: mark(c.content) }))) }
        : b.type === 'custom' ? { ...b, content: b.content && mark(b.content), children: b.children && paint(b.children) } : b);
    return { blocks: paint(document.blocks), footnotes: document.footnotes?.map(n => ({ ...n, children: paint(n.children) })) };
  };
}
