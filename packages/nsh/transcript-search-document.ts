import type { TextViewBlock, TextViewDocument, TextViewInline } from 'nsh/base';

/** Custom inline node name placed right before the active search match for exact viewport scrolling. */
export const TRANSCRIPT_FIND_ANCHOR = 'yuri-transcript-find-anchor';

export interface TranscriptSearchHighlightColors {
  match: string;
  active: string;
}

/** Browser-style high-contrast highlight colors adapted for NSH's automatic `ink_on()` contrast selection. */
export function resolveTranscriptFindHighlightColors(dark: boolean): TranscriptSearchHighlightColors {
  return dark
    ? { match: '#EAB308', active: '#FB923C' }
    : { match: '#FDE047', active: '#EA580C' };
}

export function createLiteralSearchPattern(query: string): RegExp | null {
  if (!query.trim()) return null;
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
}

export function countLiteralMatches(text: string, query: string): number {
  const pattern = createLiteralSearchPattern(query);
  if (!pattern || !text) return 0;
  let count = 0;
  while (pattern.exec(text) !== null) count++;
  return count;
}

export interface PlainTextSearchSegment {
  text: string;
  matched: boolean;
  active: boolean;
  anchor: boolean;
}

/** Splits plain text into ordinary and highlighted spans for `<Text>` consumers (quotes, assistant plain bubbles). */
export function splitPlainTextForSearch(
  text: string,
  query: string,
  activeOccurrence: number | null = null,
): { segments: PlainTextSearchSegment[] | null; matchCount: number; hasActive: boolean } {
  const pattern = createLiteralSearchPattern(query);
  if (!pattern || !text) return { segments: null, matchCount: 0, hasActive: false };

  const segments: PlainTextSearchSegment[] = [];
  let cursor = 0;
  let matchCount = 0;
  let hasActive = false;

  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const start = match.index;
    const end = start + match[0].length;
    if (end <= start) {
      pattern.lastIndex = start + 1;
      continue;
    }
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), matched: false, active: false, anchor: false });
    }
    const isActive = activeOccurrence !== null && matchCount === activeOccurrence;
    if (isActive) hasActive = true;
    segments.push({ text: text.slice(start, end), matched: true, active: isActive, anchor: isActive });
    matchCount++;
    cursor = end;
  }

  if (matchCount === 0) return { segments: null, matchCount: 0, hasActive: false };
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), matched: false, active: false, anchor: false });
  }
  return { segments, matchCount, hasActive };
}

type InlinePoint = { inline: TextViewInline; offset: number; end: number };
type LeafSpan = { start: number; end: number; matchIndex: number; active: boolean };

function hasInlineContent(inline: TextViewInline): inline is Extract<TextViewInline, { content: TextViewInline[] }> {
  return (
    inline.type === 'strong' ||
    inline.type === 'emphasis' ||
    inline.type === 'strikethrough' ||
    inline.type === 'underline' ||
    inline.type === 'superscript' ||
    inline.type === 'subscript' ||
    inline.type === 'small' ||
    inline.type === 'link' ||
    inline.type === 'textStyle' ||
    inline.type === 'highlight'
  );
}

function inlineLeafText(inline: TextViewInline): string | null {
  if (inline.type === 'text' || inline.type === 'keyboard') return inline.text;
  if (inline.type === 'code') return inline.code;
  return null;
}

function makeInlineLeaf(inline: TextViewInline, slice: string): TextViewInline {
  if (inline.type === 'code') return { type: 'code', code: slice };
  if (inline.type === 'keyboard') return { type: 'keyboard', text: slice };
  return { type: 'text', text: slice };
}

function collectInlinesSearchString(inlines: readonly TextViewInline[], out: string[]): void {
  for (let i = 0; i < inlines.length; i++) {
    const inline = inlines[i]!;
    if (hasInlineContent(inline)) {
      collectInlinesSearchString(inline.content, out);
      continue;
    }
    const leaf = inlineLeafText(inline);
    if (leaf) out.push(leaf);
  }
}

function collectBlocksSearchSegments(blocks: readonly TextViewBlock[], segments: string[]): void {
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    switch (block.type) {
      case 'paragraph':
      case 'heading': {
        const chunks: string[] = [];
        collectInlinesSearchString(block.content, chunks);
        if (chunks.length) segments.push(chunks.join(''));
        break;
      }
      case 'blockquote':
        collectBlocksSearchSegments(block.children, segments);
        break;
      case 'details': {
        const chunks: string[] = [];
        collectInlinesSearchString(block.summary, chunks);
        if (chunks.length) segments.push(chunks.join(''));
        collectBlocksSearchSegments(block.children, segments);
        break;
      }
      case 'list':
        for (let j = 0; j < block.items.length; j++) {
          collectBlocksSearchSegments(block.items[j]!.children, segments);
        }
        break;
      case 'table':
        for (let c = 0; c < block.head.length; c++) {
          const chunks: string[] = [];
          collectInlinesSearchString(block.head[c]!.content, chunks);
          if (chunks.length) segments.push(chunks.join(''));
        }
        if (block.rows) {
          for (let r = 0; r < block.rows.length; r++) {
            const row = block.rows[r]!;
            for (let c = 0; c < row.length; c++) {
              const chunks: string[] = [];
              collectInlinesSearchString(row[c]!.content, chunks);
              if (chunks.length) segments.push(chunks.join(''));
            }
          }
        }
        break;
      case 'codeBlock':
        if (block.code) segments.push(block.code);
        break;
      case 'custom':
        if (block.content?.length) {
          const chunks: string[] = [];
          collectInlinesSearchString(block.content, chunks);
          if (chunks.length) segments.push(chunks.join(''));
        }
        if (block.children?.length) collectBlocksSearchSegments(block.children, segments);
        break;
      default:
        break;
    }
  }
}

/**
 * Extracts per-block/cell searchable text segments in exact `highlightTextViewDocument` reading order.
 * Separating blocks prevents matches from falsely spanning across distinct paragraphs or table cells.
 */
export function extractTextViewDocumentSearchSegments(document: TextViewDocument): string[] {
  const segments: string[] = [];
  collectBlocksSearchSegments(document.blocks, segments);
  if (document.footnotes) {
    for (let i = 0; i < document.footnotes.length; i++) {
      collectBlocksSearchSegments(document.footnotes[i]!.children, segments);
    }
  }
  return segments;
}

/** Counts literal matches in a parsed `TextViewDocument` using the exact segment boundaries highlighted in UI. */
export function countTextViewDocumentMatches(document: TextViewDocument, query: string): number {
  const pattern = createLiteralSearchPattern(query);
  if (!pattern) return 0;
  const segments = extractTextViewDocumentSearchSegments(document);
  let total = 0;
  for (let i = 0; i < segments.length; i++) {
    pattern.lastIndex = 0;
    const seg = segments[i]!;
    while (pattern.exec(seg) !== null) total++;
  }
  return total;
}

function wrapHighlight(
  content: TextViewInline[],
  active: boolean,
  colors: TranscriptSearchHighlightColors,
): TextViewInline {
  return {
    type: 'highlight',
    color: active ? colors.active : colors.match,
    content: active ? [{ type: 'underline', content }] : content,
  };
}

function highlightCodeBlockContent(
  code: string,
  pattern: RegExp,
  state: { occurrence: number; hasActiveAnchor: boolean },
  activeOccurrence: number | null,
  colors: TranscriptSearchHighlightColors,
  anchorName: string,
): TextViewInline[] | null {
  if (!code) return null;
  pattern.lastIndex = 0;
  const out: TextViewInline[] = [];
  let cursor = 0;
  let matched = false;

  for (let match = pattern.exec(code); match !== null; match = pattern.exec(code)) {
    const start = match.index;
    const end = start + match[0].length;
    if (end <= start) {
      pattern.lastIndex = start + 1;
      continue;
    }
    matched = true;
    const occ = state.occurrence++;
    const active = activeOccurrence !== null && occ === activeOccurrence;
    if (start > cursor) {
      out.push({ type: 'text', text: code.slice(cursor, start) });
    }
    if (active) {
      out.push({ type: 'custom', name: anchorName });
      state.hasActiveAnchor = true;
    }
    out.push(wrapHighlight([{ type: 'text', text: code.slice(start, end) }], active, colors));
    cursor = end;
  }

  if (!matched) return null;
  if (cursor < code.length) {
    out.push({ type: 'text', text: code.slice(cursor) });
  }
  return out;
}

function highlightInlines(
  inlines: TextViewInline[],
  pattern: RegExp,
  state: { occurrence: number; hasActiveAnchor: boolean },
  activeOccurrence: number | null,
  colors: TranscriptSearchHighlightColors,
  anchorName: string,
): TextViewInline[] {
  const points: InlinePoint[] = [];
  const chunks: string[] = [];

  const collect = (nodes: readonly TextViewInline[]) => {
    for (let i = 0; i < nodes.length; i++) {
      const inline = nodes[i]!;
      if (hasInlineContent(inline)) {
        collect(inline.content);
        continue;
      }
      const leaf = inlineLeafText(inline);
      if (!leaf) continue;
      chunks.push(leaf);
      for (let off = 0; off < leaf.length; off++) {
        points.push({ inline, offset: off, end: off + 1 });
      }
    }
  };
  collect(inlines);
  if (!points.length) return inlines;

  const rendered = chunks.join('');
  pattern.lastIndex = 0;
  const leafSpans = new Map<TextViewInline, LeafSpan[]>();
  let anyMatch = false;

  for (let match = pattern.exec(rendered); match !== null; match = pattern.exec(rendered)) {
    const start = match.index;
    const end = start + match[0].length;
    if (end <= start || start >= points.length) {
      pattern.lastIndex = start + 1;
      continue;
    }
    anyMatch = true;
    const occ = state.occurrence++;
    const active = activeOccurrence !== null && occ === activeOccurrence;
    const clampedEnd = Math.min(end, points.length);

    let p = start;
    while (p < clampedEnd) {
      const pt = points[p]!;
      const inline = pt.inline;
      const spanStart = pt.offset;
      let spanEnd = pt.end;
      p++;
      while (p < clampedEnd && points[p]!.inline === inline) {
        spanEnd = points[p]!.end;
        p++;
      }
      const list = leafSpans.get(inline);
      const entry: LeafSpan = { start: spanStart, end: spanEnd, matchIndex: occ, active };
      if (list) list.push(entry);
      else leafSpans.set(inline, [entry]);
    }
  }

  if (!anyMatch) return inlines;

  let anchoredActive = false;
  const rewrite = (nodes: TextViewInline[]): TextViewInline[] => {
    let out: TextViewInline[] | null = null;
    for (let i = 0; i < nodes.length; i++) {
      const inline = nodes[i]!;
      const spans = leafSpans.get(inline);
      if (spans) {
        if (!out) out = nodes.slice(0, i);
        const leaf = inlineLeafText(inline)!;
        let cursor = 0;
        for (let s = 0; s < spans.length; s++) {
          const span = spans[s]!;
          if (span.start > cursor) {
            out.push(makeInlineLeaf(inline, leaf.slice(cursor, span.start)));
          }
          if (span.active && !anchoredActive) {
            anchoredActive = true;
            state.hasActiveAnchor = true;
            out.push({ type: 'custom', name: anchorName });
          }
          // A matched slice is always a plain text leaf: `code`/`keyboard` spans paint their own background over the
          // highlight while inheriting its `ink_on` text color, which leaves dark ink on a dark code background.
          out.push(wrapHighlight([{ type: 'text', text: leaf.slice(span.start, span.end) }], span.active, colors));
          cursor = span.end;
        }
        if (cursor < leaf.length) {
          out.push(makeInlineLeaf(inline, leaf.slice(cursor)));
        }
        continue;
      }
      if (hasInlineContent(inline)) {
        const nextContent = rewrite(inline.content);
        if (nextContent !== inline.content) {
          if (!out) out = nodes.slice(0, i);
          out.push({ ...inline, content: nextContent });
        } else if (out) {
          out.push(inline);
        }
        continue;
      }
      if (out) out.push(inline);
    }
    return out ?? nodes;
  };

  return rewrite(inlines);
}

/**
 * Decorates a parsed `TextViewDocument` with browser-style search match highlights and an
 * inline anchor custom node on the active match. Untouched blocks keep referential identity.
 */
export function highlightTextViewDocument(
  document: TextViewDocument,
  query: string,
  options: {
    activeOccurrence?: number | null;
    colors: TranscriptSearchHighlightColors;
    anchorName?: string;
  },
): { document: TextViewDocument; matchCount: number; hasActiveAnchor: boolean } {
  const pattern = createLiteralSearchPattern(query);
  if (!pattern) return { document, matchCount: 0, hasActiveAnchor: false };

  const activeOccurrence = options.activeOccurrence ?? null;
  const anchorName = options.anchorName ?? TRANSCRIPT_FIND_ANCHOR;
  const state = { occurrence: 0, hasActiveAnchor: false };

  const mapBlock = (block: TextViewBlock): TextViewBlock => {
    switch (block.type) {
      case 'paragraph':
      case 'heading': {
        const content = highlightInlines(block.content, pattern, state, activeOccurrence, options.colors, anchorName);
        return content === block.content ? block : { ...block, content };
      }
      case 'blockquote': {
        const children = mapBlocks(block.children);
        return children === block.children ? block : { ...block, children };
      }
      case 'details': {
        const summary = highlightInlines(block.summary, pattern, state, activeOccurrence, options.colors, anchorName);
        const children = mapBlocks(block.children);
        return summary === block.summary && children === block.children ? block : { ...block, summary, children };
      }
      case 'list': {
        let items: typeof block.items | null = null;
        for (let i = 0; i < block.items.length; i++) {
          const item = block.items[i]!;
          const children = mapBlocks(item.children);
          if (children !== item.children) {
            if (!items) items = block.items.slice(0, i);
            items.push({ ...item, children });
          } else if (items) {
            items.push(item);
          }
        }
        return items ? { ...block, items } : block;
      }
      case 'table': {
        let head: typeof block.head | null = null;
        for (let i = 0; i < block.head.length; i++) {
          const cell = block.head[i]!;
          const content = highlightInlines(cell.content, pattern, state, activeOccurrence, options.colors, anchorName);
          if (content !== cell.content) {
            if (!head) head = block.head.slice(0, i);
            head.push({ ...cell, content });
          } else if (head) {
            head.push(cell);
          }
        }
        type TableRow = NonNullable<typeof block.rows>[number];
        let rows: TableRow[] | null = null;
        if (block.rows) {
          for (let r = 0; r < block.rows.length; r++) {
            const row = block.rows[r]!;
            let nextRow: TableRow | null = null;
            for (let c = 0; c < row.length; c++) {
              const cell = row[c]!;
              const content = highlightInlines(cell.content, pattern, state, activeOccurrence, options.colors, anchorName);
              if (content !== cell.content) {
                if (!nextRow) nextRow = row.slice(0, c);
                nextRow.push({ ...cell, content });
              } else if (nextRow) {
                nextRow.push(cell);
              }
            }
            if (nextRow) {
              if (!rows) rows = block.rows.slice(0, r);
              rows.push(nextRow);
            } else if (rows) {
              rows.push(row);
            }
          }
        }
        return head || rows ? { ...block, head: head ?? block.head, rows: rows ?? block.rows } : block;
      }
      case 'codeBlock': {
        const content = highlightCodeBlockContent(
          block.code,
          pattern,
          state,
          activeOccurrence,
          options.colors,
          anchorName,
        );
        return content ? { ...block, content } : block;
      }
      case 'custom': {
        const content = block.content
          ? highlightInlines(block.content, pattern, state, activeOccurrence, options.colors, anchorName)
          : block.content;
        const children = block.children ? mapBlocks(block.children) : block.children;
        return content === block.content && children === block.children ? block : { ...block, content, children };
      }
      default:
        return block;
    }
  };

  const mapBlocks = (blocks: TextViewBlock[]): TextViewBlock[] => {
    let next: TextViewBlock[] | null = null;
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]!;
      const mapped = mapBlock(block);
      if (mapped !== block) {
        if (!next) next = blocks.slice(0, i);
        next.push(mapped);
      } else if (next) {
        next.push(block);
      }
    }
    return next ?? blocks;
  };

  const nextBlocks = mapBlocks(document.blocks);
  let nextFootnotes = document.footnotes;
  if (document.footnotes?.length) {
    let mappedNotes: typeof document.footnotes | null = null;
    for (let i = 0; i < document.footnotes.length; i++) {
      const note = document.footnotes[i]!;
      const children = mapBlocks(note.children);
      if (children !== note.children) {
        if (!mappedNotes) mappedNotes = document.footnotes.slice(0, i);
        mappedNotes.push({ ...note, children });
      } else if (mappedNotes) {
        mappedNotes.push(note);
      }
    }
    if (mappedNotes) nextFootnotes = mappedNotes;
  }

  const nextDocument =
    nextBlocks === document.blocks && nextFootnotes === document.footnotes
      ? document
      : { blocks: nextBlocks, ...(nextFootnotes ? { footnotes: nextFootnotes } : {}) };

  return {
    document: nextDocument,
    matchCount: state.occurrence,
    hasActiveAnchor: state.hasActiveAnchor,
  };
}
