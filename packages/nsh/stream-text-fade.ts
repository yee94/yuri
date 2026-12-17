import { cleanup, lifecycle, platform, reduceMotion, signal, untracked } from 'nsh';
import type { TextViewBlock, TextViewDocument, TextViewInline } from 'nsh/base';

/** Gentle streaming text ink-in parameters (fine 2-grapheme wave, soft 520ms reveal). */
export const STREAM_FADE_DURATION_MS = 520;
export const STREAM_FADE_STAGGER_MS = 18;
export const STREAM_FADE_MAX_DELAY_MS = 220;
export const STREAM_FADE_MAX_GROUPS = 32;
export const STREAM_FADE_GRAPHEMES_PER_GROUP = 2;
/** Active trailing character span (~3.5 desktop lines) before fast streams gently accelerate older groups. */
const STREAM_FADE_TAIL_CHARS = 180;
/** Upper length bound for fading a newly mounted first chunk so recycled long rows never re-fade. */
const STREAM_FADE_INITIAL_MAX_CHARS = 160;
/** Adaptive frame pacing for JS->Rust document recolor commits (~60fps normal, ~42fps medium, ~31fps long). */
export const STREAM_FADE_FRAME_MS = 16;
export const STREAM_FADE_LONG_DOC_BLOCKS = 24;
export const STREAM_FADE_LONG_DOC_CHARS = 4_000;
export const STREAM_FADE_LONG_DOC_FRAME_MS = 24;
export const STREAM_FADE_VERY_LONG_DOC_BLOCKS = 48;
export const STREAM_FADE_VERY_LONG_DOC_CHARS = 9_000;
export const STREAM_FADE_VERY_LONG_DOC_FRAME_MS = 32;
/** Above these budgets skip per-frame JS document bridging so Rust Incremental stays fast. */
export const STREAM_FADE_MAX_DOC_BLOCKS = 80;
export const STREAM_FADE_MAX_DOC_CHARS = 16_000;

export function resolveStreamFadeFrameMs(blockCount: number, charCount: number): number {
  if (blockCount > STREAM_FADE_VERY_LONG_DOC_BLOCKS || charCount > STREAM_FADE_VERY_LONG_DOC_CHARS) {
    return STREAM_FADE_VERY_LONG_DOC_FRAME_MS;
  }
  if (blockCount > STREAM_FADE_LONG_DOC_BLOCKS || charCount > STREAM_FADE_LONG_DOC_CHARS) {
    return STREAM_FADE_LONG_DOC_FRAME_MS;
  }
  return STREAM_FADE_FRAME_MS;
}

export function sameStreamFadeRuns(a: readonly StreamFadeRun[], b: readonly StreamFadeRun[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.start !== y.start || x.end !== y.end || x.alphaByte !== y.alphaByte) return false;
  }
  return true;
}

export interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface StreamFadePalette {
  text: RgbaColor;
  link: RgbaColor;
}

export interface StreamFadeGroup {
  start: number;
  end: number;
  startAt: number;
  duration: number;
}

export interface StreamFadeRun {
  start: number;
  end: number;
  alphaByte: number;
}

export interface IndexedFadeDocument {
  document: TextViewDocument;
  plainText: string;
  blockLengths: number[];
  footnoteLengths: number[];
}

export interface PlainTextFadeSegment {
  text: string;
  color?: string;
}

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (graphemeSegmenter) {
    const out: string[] = [];
    for (const part of graphemeSegmenter.segment(text)) out.push(part.segment);
    return out;
  }
  return Array.from(text);
}

const EASE_LUT_STEPS = 256;
const EASE_LUT = (() => {
  const table = new Float32Array(EASE_LUT_STEPS + 1);
  const x1 = 0.38;
  const x2 = 0.2;
  // x(u) = (1 - 3*x2 + 3*x1)*u^3 + (3*x2 - 6*x1)*u^2 + 3*x1*u
  const ax = 1 - 3 * x2 + 3 * x1;
  const bx = 3 * x2 - 6 * x1;
  const cx = 3 * x1;
  table[0] = 0;
  table[EASE_LUT_STEPS] = 1;
  for (let s = 1; s < EASE_LUT_STEPS; s++) {
    const raw = s / EASE_LUT_STEPS;
    let u = raw;
    for (let i = 0; i < 8; i++) {
      const x = ((ax * u + bx) * u + cx) * u - raw;
      const dx = (3 * ax * u + 2 * bx) * u + cx;
      if (Math.abs(dx) < 1e-7) break;
      u = Math.min(1, Math.max(0, u - x / dx));
    }
    // y1 = 0, y2 = 1 -> y(u) = 3*(1-u)*u^2 + u^3 = (3 - 2*u)*u^2
    table[s] = Math.min(1, Math.max(0, (3 - 2 * u) * u * u));
  }
  return table;
})();

/**
 * Gentle ink-in easing curve (`cubic-bezier(0.38, 0, 0.2, 1)`):
 * deliberate whisper start that keeps arriving words visibly misty before blooming into crisp ink.
 * Backed by a precomputed 257-entry LUT for O(1) per-frame sampling with zero Newton iterations.
 */
export function streamFadeEaseOut(raw: number): number {
  if (raw <= 0) return 0;
  if (raw >= 1) return 1;
  const scaled = raw * EASE_LUT_STEPS;
  const idx = scaled | 0;
  const frac = scaled - idx;
  const lo = EASE_LUT[idx]!;
  return frac === 0 ? lo : lo + (EASE_LUT[idx + 1]! - lo) * frac;
}

const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(255, Math.max(0, Math.round(value)));
}

function hexByte(value: number): string {
  return HEX_BYTE[clampByte(value)]!;
}

function formatColorPrefix(base: RgbaColor): string {
  return `#${HEX_BYTE[clampByte(base.r)]}${HEX_BYTE[clampByte(base.g)]}${HEX_BYTE[clampByte(base.b)]}`;
}

function formatPrefixWithFadeAlpha(prefix: string, baseAlpha: number, alphaByte: number): string {
  const scaledAlpha = clampByte((baseAlpha * clampByte(alphaByte)) / 255);
  return `${prefix}${HEX_BYTE[scaledAlpha]}`;
}

export function parseFadeColor(input: unknown): RgbaColor | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      if (!/^[\da-f]+$/i.test(hex)) return null;
      const r = parseInt(hex[0]! + hex[0]!, 16);
      const g = parseInt(hex[1]! + hex[1]!, 16);
      const b = parseInt(hex[2]! + hex[2]!, 16);
      const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) : 255;
      return { r, g, b, a };
    }
    if (hex.length === 6 || hex.length === 8) {
      if (!/^[\da-f]+$/i.test(hex)) return null;
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) : 255;
      return { r, g, b, a };
    }
    return null;
  }
  const rgbMatch = /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i.exec(trimmed);
  if (!rgbMatch) return null;
  const r = clampByte(Number(rgbMatch[1]));
  const g = clampByte(Number(rgbMatch[2]));
  const b = clampByte(Number(rgbMatch[3]));
  let a = 255;
  if (rgbMatch[4] !== undefined) {
    const rawAlpha = rgbMatch[4];
    a = rawAlpha.endsWith('%')
      ? clampByte((parseFloat(rawAlpha) / 100) * 255)
      : clampByte(parseFloat(rawAlpha) * 255);
  }
  return { r, g, b, a };
}

export function formatColorWithFadeAlpha(base: RgbaColor, alphaByte: number): string {
  const scaledAlpha = clampByte((base.a * clampByte(alphaByte)) / 255);
  return `#${hexByte(base.r)}${hexByte(base.g)}${hexByte(base.b)}${hexByte(scaledAlpha)}`;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

export type StreamFadeSyncMode = boolean | 'finishing';

export interface StreamTextFadeTracker {
  sync(nextText: string, enabled: StreamFadeSyncMode, now: number, identity?: string, fadeInitial?: boolean): boolean;
  sample(now: number): StreamFadeRun[];
  hasActive(now: number): boolean;
  reset(): void;
}

/**
 * Pure incremental suffix fade tracker for gentle native streaming text reveal:
 * - Initial visible text stays opaque; only appended suffixes animate.
 * - Suffixes split into fine 2-grapheme groups with 320ms gentle ease and 14ms monotonic wave stagger (max 160ms).
 * - Consecutive chunks chain off the current wave frontier so characters always appear in reading order.
 * - Bursts share reveal times so the entire suffix fades within the fixed group budget.
 * - `'finishing'` mode lets the final words finish fading smoothly on stream end instead of snapping.
 * - Identity change, authoritative replacement, reduced motion, backgrounding, or reset settle at once.
 */
export function createStreamTextFadeTracker(): StreamTextFadeTracker {
  let identity: string | undefined;
  let initialized = false;
  let wasLive = false;
  let seenText = '';
  let groups: StreamFadeGroup[] = [];

  const prune = (now: number) => {
    if (!groups.length) return;
    let firstLive = 0;
    while (firstLive < groups.length && now >= groups[firstLive]!.startAt + groups[firstLive]!.duration) {
      firstLive++;
    }
    if (firstLive > 0) groups.splice(0, firstLive);
  };

  const enqueueDelta = (deltaStart: number, delta: string, now: number) => {
    if (!delta) return;
    const graphemes = splitGraphemes(delta);
    if (!graphemes.length) return;
    const groupSize = Math.max(STREAM_FADE_GRAPHEMES_PER_GROUP, Math.ceil(graphemes.length / STREAM_FADE_MAX_GROUPS));
    let offset = deltaStart;

    // If output outruns the wave, advance older groups progressively instead of
    // scrolling transparent text past the reader. Never delay an existing group.
    const end = deltaStart + delta.length;
    if (groups.length && end - groups[0]!.start > STREAM_FADE_TAIL_CHARS) {
      for (const group of groups) {
        const lead = Math.min(1, (end - group.end) / STREAM_FADE_TAIL_CHARS);
        group.startAt = Math.min(group.startAt, now - lead * group.duration);
      }
      prune(now);
    }
    const maxStartAt = now + STREAM_FADE_MAX_DELAY_MS;
    const lastStartAt = groups.length ? groups[groups.length - 1]!.startAt : -Infinity;
    const waveBase = Math.max(now, Math.min(maxStartAt, lastStartAt + STREAM_FADE_STAGGER_MS));

    for (let i = 0, groupIndex = 0; i < graphemes.length; i += groupSize, groupIndex++) {
      let groupLen = 0;
      const endIndex = Math.min(graphemes.length, i + groupSize);
      for (let j = i; j < endIndex; j++) groupLen += graphemes[j]!.length;
      if (groupLen <= 0) continue;
      const startAt = Math.min(maxStartAt, waveBase + groupIndex * STREAM_FADE_STAGGER_MS);
      const last = groups.at(-1);
      if (last && last.end === offset && last.startAt === startAt) last.end += groupLen;
      else groups.push({ start: offset, end: offset + groupLen, startAt, duration: STREAM_FADE_DURATION_MS });
      offset += groupLen;
    }
    // Coalesce adjacent groups with closest start times instead of snapping older text opaque.
    while (groups.length > STREAM_FADE_MAX_GROUPS) {
      let closest = 1;
      for (let i = 2; i < groups.length; i++) {
        if (groups[i]!.startAt - groups[i - 1]!.startAt < groups[closest]!.startAt - groups[closest - 1]!.startAt) {
          closest = i;
        }
      }
      groups[closest - 1]!.end = groups[closest]!.end;
      groups.splice(closest, 1);
    }
  };

  return {
    sync(nextText: string, mode: StreamFadeSyncMode, now: number, nextIdentity?: string, fadeInitial = false): boolean {
      if (nextIdentity !== identity) {
        identity = nextIdentity;
        initialized = true;
        wasLive = mode === true;
        seenText = nextText;
        groups = [];
        if (fadeInitial && mode === true && nextText.length > 0 && nextText.length <= STREAM_FADE_INITIAL_MAX_CHARS) {
          enqueueDelta(0, nextText, now);
          return groups.length > 0;
        }
        return false;
      }
      if (mode === false) {
        initialized = true;
        wasLive = false;
        seenText = nextText;
        groups = [];
        return false;
      }
      if (mode === 'finishing') {
        if (!initialized || !wasLive) {
          initialized = true;
          wasLive = false;
          seenText = nextText;
          groups = [];
          return false;
        }
        prune(now);
        if (nextText === seenText) {
          if (!groups.length) wasLive = false;
          return groups.length > 0;
        }
        if (nextText.startsWith(seenText)) {
          const delta = nextText.slice(seenText.length);
          const start = seenText.length;
          seenText = nextText;
          enqueueDelta(start, delta, now);
          if (!groups.length) wasLive = false;
          return groups.length > 0;
        }
        const prefix = commonPrefixLength(seenText, nextText);
        if (nextText.length <= seenText.length || seenText.length - prefix > 8) {
          seenText = nextText;
          groups = [];
          wasLive = false;
          return false;
        }
        groups = groups.filter(g => g.end <= prefix);
        const appendStart = Math.max(prefix, seenText.length);
        const delta = nextText.slice(appendStart);
        seenText = nextText;
        enqueueDelta(appendStart, delta, now);
        if (!groups.length) wasLive = false;
        return groups.length > 0;
      }
      if (!initialized) {
        initialized = true;
        wasLive = true;
        seenText = nextText;
        groups = [];
        return false;
      }
      wasLive = true;
      prune(now);
      if (nextText === seenText) return groups.length > 0;
      if (nextText.startsWith(seenText)) {
        const delta = nextText.slice(seenText.length);
        const start = seenText.length;
        seenText = nextText;
        enqueueDelta(start, delta, now);
        return groups.length > 0;
      }
      const prefix = commonPrefixLength(seenText, nextText);
      // Treat shrink or non-tail rewrite as an authoritative replacement and settle immediately.
      if (nextText.length <= seenText.length || seenText.length - prefix > 8) {
        seenText = nextText;
        groups = [];
        return false;
      }
      // Small trailing Markdown closure adjustment while still growing: keep settled prefix groups only.
      groups = groups.filter(g => g.end <= prefix);
      const appendStart = Math.max(prefix, seenText.length);
      const delta = nextText.slice(appendStart);
      seenText = nextText;
      enqueueDelta(appendStart, delta, now);
      return groups.length > 0;
    },

    sample(now: number): StreamFadeRun[] {
      prune(now);
      if (!groups.length) return [];
      const runs: StreamFadeRun[] = [];
      for (let i = 0; i < groups.length; i++) {
        const g = groups[i]!;
        const progress = (now - g.startAt) / g.duration;
        const rawByte = clampByte(streamFadeEaseOut(progress) * 255);
        // 128 perceptual levels (2-byte quantization): lossless on 10-bit displays while
        // coalescing adjacent slow-tail groups and skipping unchanged FFI frames.
        if (rawByte >= 254) continue;
        const alphaByte = rawByte <= 1 ? rawByte : rawByte & 0xfe;
        const prev = runs.length ? runs[runs.length - 1] : undefined;
        if (prev && prev.end === g.start && prev.alphaByte === alphaByte) {
          prev.end = g.end;
        } else {
          runs.push({ start: g.start, end: g.end, alphaByte });
        }
      }
      return runs;
    },

    hasActive(now: number): boolean {
      prune(now);
      return groups.length > 0;
    },

    reset() {
      identity = undefined;
      initialized = false;
      wasLive = false;
      seenText = '';
      groups = [];
    },
  };
}

function collectInlinesText(inlines: readonly TextViewInline[], chunks: string[]): number {
  let len = 0;
  for (let i = 0; i < inlines.length; i++) {
    const inline = inlines[i]!;
    if (inline.type === 'text') {
      if (inline.text) {
        chunks.push(inline.text);
        len += inline.text.length;
      }
      continue;
    }
    if (
      inline.type === 'strong' ||
      inline.type === 'emphasis' ||
      inline.type === 'strikethrough' ||
      inline.type === 'underline' ||
      inline.type === 'superscript' ||
      inline.type === 'subscript' ||
      inline.type === 'small' ||
      inline.type === 'link' ||
      inline.type === 'textStyle'
    ) {
      len += collectInlinesText(inline.content, chunks);
    }
  }
  return len;
}

function collectBlockText(block: TextViewBlock, chunks: string[]): number {
  switch (block.type) {
    case 'paragraph':
    case 'heading':
      return collectInlinesText(block.content, chunks);
    case 'blockquote':
      return collectBlocksText(block.children, chunks);
    case 'details':
      return collectInlinesText(block.summary, chunks) + collectBlocksText(block.children, chunks);
    case 'list': {
      let total = 0;
      for (let i = 0; i < block.items.length; i++) {
        total += collectBlocksText(block.items[i]!.children, chunks);
      }
      return total;
    }
    case 'table': {
      let total = 0;
      for (let i = 0; i < block.head.length; i++) total += collectInlinesText(block.head[i]!.content, chunks);
      if (block.rows) {
        for (let r = 0; r < block.rows.length; r++) {
          const row = block.rows[r]!;
          for (let c = 0; c < row.length; c++) total += collectInlinesText(row[c]!.content, chunks);
        }
      }
      return total;
    }
    default:
      return 0;
  }
}

function collectBlocksText(blocks: readonly TextViewBlock[], chunks: string[]): number {
  let total = 0;
  for (let i = 0; i < blocks.length; i++) total += collectBlockText(blocks[i]!, chunks);
  return total;
}

/**
 * Indexes a parsed `TextViewDocument` once per Markdown update so animation frames
 * skip untouched historical blocks in O(1) without reparsing or cloning them.
 */
export function indexDocumentForStreamFade(document: TextViewDocument): IndexedFadeDocument {
  const chunks: string[] = [];
  const blockLengths: number[] = new Array(document.blocks.length);
  for (let i = 0; i < document.blocks.length; i++) {
    blockLengths[i] = collectBlockText(document.blocks[i]!, chunks);
  }
  const footnoteLengths: number[] = document.footnotes ? new Array(document.footnotes.length) : [];
  if (document.footnotes) {
    for (let i = 0; i < document.footnotes.length; i++) {
      footnoteLengths[i] = collectBlocksText(document.footnotes[i]!.children, chunks);
    }
  }
  return {
    document,
    plainText: chunks.join(''),
    blockLengths,
    footnoteLengths,
  };
}

function splitTextByRuns(
  text: string,
  nodeStart: number,
  runs: readonly StreamFadeRun[],
  colorPrefix: string,
  baseAlpha: number,
): TextViewInline[] | null {
  const nodeEnd = nodeStart + text.length;
  let first = -1;
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i]!;
    if (r.end > nodeStart && r.start < nodeEnd) {
      first = i;
      break;
    }
    if (r.start >= nodeEnd) break;
  }
  if (first < 0) return null;

  const out: TextViewInline[] = [];
  let cursor = nodeStart;
  for (let i = first; i < runs.length; i++) {
    const r = runs[i]!;
    if (r.start >= nodeEnd) break;
    const segStart = Math.max(cursor, r.start);
    const segEnd = Math.min(nodeEnd, r.end);
    if (segStart > cursor) {
      out.push({ type: 'text', text: text.slice(cursor - nodeStart, segStart - nodeStart) });
    }
    if (segEnd > segStart) {
      out.push({
        type: 'textStyle',
        color: formatPrefixWithFadeAlpha(colorPrefix, baseAlpha, r.alphaByte),
        content: [{ type: 'text', text: text.slice(segStart - nodeStart, segEnd - nodeStart) }],
      });
      cursor = segEnd;
    }
  }
  if (cursor < nodeEnd) {
    out.push({ type: 'text', text: text.slice(cursor - nodeStart) });
  }
  return out;
}

/**
 * Applies active fade runs onto an indexed `TextViewDocument` using `Inline::TextStyle`
 * (`#rrggbbaa`), which hits NSH's `same_but_colors` + `recolored_ranges` zero-relayout path.
 * Untouched historical blocks keep referential identity.
 */
export function applyStreamFadeToDocument(
  indexed: IndexedFadeDocument,
  runs: readonly StreamFadeRun[],
  palette: StreamFadePalette,
): TextViewDocument {
  if (!runs.length) return indexed.document;
  const minStart = runs[0]!.start;
  const maxEnd = runs[runs.length - 1]!.end;
  if (minStart >= maxEnd) return indexed.document;

  const textPrefix = formatColorPrefix(palette.text);
  const textAlpha = palette.text.a;
  const linkPrefix = formatColorPrefix(palette.link);
  const linkAlpha = palette.link.a;
  const state = { cursor: 0 };

  const mapInlines = (inlines: TextViewInline[], activePrefix: string, activeAlpha: number): TextViewInline[] => {
    let out: TextViewInline[] | null = null;
    for (let i = 0; i < inlines.length; i++) {
      const inline = inlines[i]!;
      if (inline.type === 'text') {
        const start = state.cursor;
        const len = inline.text.length;
        state.cursor += len;
        if (len > 0 && state.cursor > minStart && start < maxEnd) {
          const split = splitTextByRuns(inline.text, start, runs, activePrefix, activeAlpha);
          if (split) {
            if (!out) out = inlines.slice(0, i);
            for (let s = 0; s < split.length; s++) out.push(split[s]!);
            continue;
          }
        }
        if (out) out.push(inline);
        continue;
      }
      if (inline.type === 'link') {
        const nextContent = mapInlines(inline.content, linkPrefix, linkAlpha);
        if (nextContent !== inline.content) {
          if (!out) out = inlines.slice(0, i);
          out.push({ ...inline, content: nextContent });
        } else if (out) {
          out.push(inline);
        }
        continue;
      }
      if (inline.type === 'textStyle') {
        const explicitColor = parseFadeColor(inline.color);
        const nextContent = explicitColor
          ? mapInlines(inline.content, formatColorPrefix(explicitColor), explicitColor.a)
          : mapInlines(inline.content, activePrefix, activeAlpha);
        if (nextContent !== inline.content) {
          if (!out) out = inlines.slice(0, i);
          out.push({ ...inline, content: nextContent });
        } else if (out) {
          out.push(inline);
        }
        continue;
      }
      if (
        inline.type === 'strong' ||
        inline.type === 'emphasis' ||
        inline.type === 'strikethrough' ||
        inline.type === 'underline' ||
        inline.type === 'superscript' ||
        inline.type === 'subscript' ||
        inline.type === 'small'
      ) {
        const nextContent = mapInlines(inline.content, activePrefix, activeAlpha);
        if (nextContent !== inline.content) {
          if (!out) out = inlines.slice(0, i);
          out.push({ ...inline, content: nextContent });
        } else if (out) {
          out.push(inline);
        }
        continue;
      }
      if (out) out.push(inline);
    }
    return out ?? inlines;
  };

  const mapBlock = (block: TextViewBlock): TextViewBlock => {
    switch (block.type) {
      case 'paragraph':
      case 'heading': {
        const content = mapInlines(block.content, textPrefix, textAlpha);
        return content === block.content ? block : { ...block, content };
      }
      case 'blockquote': {
        const children = mapBlocks(block.children);
        return children === block.children ? block : { ...block, children };
      }
      case 'details': {
        const summary = mapInlines(block.summary, textPrefix, textAlpha);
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
          const content = mapInlines(cell.content, textPrefix, textAlpha);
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
              const content = mapInlines(cell.content, textPrefix, textAlpha);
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

  const origBlocks = indexed.document.blocks;
  let blocksChanged = false;
  const nextBlocks = new Array<TextViewBlock>(origBlocks.length);
  for (let i = 0; i < origBlocks.length; i++) {
    const block = origBlocks[i]!;
    const len = indexed.blockLengths[i] ?? 0;
    const start = state.cursor;
    const end = start + len;
    if (len === 0 || end <= minStart || start >= maxEnd) {
      state.cursor = end;
      nextBlocks[i] = block;
      continue;
    }
    const mapped = mapBlock(block);
    if (mapped !== block) blocksChanged = true;
    nextBlocks[i] = mapped;
  }

  let footnotesChanged = false;
  const origFootnotes = indexed.document.footnotes;
  let nextFootnotes = origFootnotes;
  if (origFootnotes && origFootnotes.length > 0) {
    const mappedFootnotes = new Array(origFootnotes.length);
    for (let i = 0; i < origFootnotes.length; i++) {
      const note = origFootnotes[i]!;
      const len = indexed.footnoteLengths[i] ?? 0;
      const start = state.cursor;
      const end = start + len;
      if (len === 0 || end <= minStart || start >= maxEnd) {
        state.cursor = end;
        mappedFootnotes[i] = note;
        continue;
      }
      const children = mapBlocks(note.children);
      if (children !== note.children) {
        footnotesChanged = true;
        mappedFootnotes[i] = { ...note, children };
      } else {
        mappedFootnotes[i] = note;
      }
    }
    if (footnotesChanged) nextFootnotes = mappedFootnotes;
  }

  if (!blocksChanged && !footnotesChanged) return indexed.document;
  return {
    blocks: blocksChanged ? nextBlocks : origBlocks,
    ...(nextFootnotes ? { footnotes: nextFootnotes } : {}),
  };
}

/** Splits a plain text string into opaque and alpha-faded spans for `<Text>` consumers. */
export function applyStreamFadeToPlainText(
  text: string,
  runs: readonly StreamFadeRun[],
  color: RgbaColor,
): PlainTextFadeSegment[] | null {
  if (!text || !runs.length) return null;
  const prefix = formatColorPrefix(color);
  const baseAlpha = color.a;
  const out: PlainTextFadeSegment[] = [];
  let cursor = 0;
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i]!;
    const start = Math.max(cursor, r.start);
    const end = Math.min(text.length, r.end);
    if (start > cursor) out.push({ text: text.slice(cursor, start) });
    if (end > start) {
      out.push({ text: text.slice(start, end), color: formatPrefixWithFadeAlpha(prefix, baseAlpha, r.alphaByte) });
      cursor = end;
    }
  }
  if (!out.length) return null;
  if (cursor < text.length) out.push({ text: text.slice(cursor) });
  return out;
}

/** Matches `text-motion.tsx`: desktop unfocused visible windows still animate, background pauses. */
export function isStreamFadeEnvironmentLive(current?: () => boolean): boolean {
  const visible =
    platform.os === 'macos' || platform.os === 'windows'
      ? lifecycle() !== 'background'
      : lifecycle() === 'active';
  return visible && !reduceMotion() && (current?.() ?? true);
}

/** Monotonic millisecond clock shared by tracker sync, sampling, and rAF ticks. */
export function streamFadeNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Coordinates rAF-driven ticks for a single streaming text owner.
 * Zero background work once every active fade group reaches full opacity.
 */
export function createStreamFadeFrameDriver(getMinFrameMs: () => number = () => STREAM_FADE_FRAME_MS) {
  const frame = signal(0);
  let rafID: number | undefined;
  let lastTickAt = 0;
  let disposed = false;
  let stepping = false;
  let stoppedDuringStep = false;

  const stop = () => {
    if (stepping) stoppedDuringStep = true;
    if (rafID !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafID);
    }
    rafID = undefined;
  };

  const ensureRunning = (shouldContinue: () => boolean) => {
    if (disposed || rafID !== undefined) return;
    if (stepping) {
      stoppedDuringStep = false;
      return;
    }
    if (typeof requestAnimationFrame !== 'function') return;
    const step = () => {
      rafID = undefined;
      if (disposed) return;
      stepping = true;
      stoppedDuringStep = false;
      try {
        const now = streamFadeNow();
        const minFrame = Math.max(0, getMinFrameMs());
        if (lastTickAt === 0 || now - lastTickAt >= minFrame) {
          lastTickAt = now;
          frame.set(untracked(frame) + 1);
        }
      } finally {
        stepping = false;
      }
      if (!disposed && !stoppedDuringStep && rafID === undefined && shouldContinue()) {
        rafID = requestAnimationFrame(step);
      } else if (rafID === undefined) {
        lastTickAt = 0;
      }
    };
    rafID = requestAnimationFrame(step);
  };

  cleanup(() => {
    disposed = true;
    stop();
  });

  return {
    frame,
    ensureRunning,
    stop: () => {
      lastTickAt = 0;
      stop();
    },
  };
}
