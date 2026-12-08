import { cleanup, lifecycle, platform, reduceMotion, signal, untracked } from 'nsh';
import type { TextViewBlock, TextViewDocument, TextViewInline } from 'nsh/base';

/** Mirrors Electron `MotionStreamText` (packages/ui/src/components/chat/markstream/MotionStreamText.tsx). */
export const STREAM_FADE_DURATION_MS = 160;
export const STREAM_FADE_STAGGER_MS = 8;
export const STREAM_FADE_MAX_DELAY_MS = 80;
export const STREAM_FADE_MAX_GROUPS = 24;
export const STREAM_FADE_GRAPHEMES_PER_GROUP = 4;
/** Frame pacing for JS->Rust document recolor commits (~60fps short docs, ~30fps longer docs). */
export const STREAM_FADE_FRAME_MS = 16;
export const STREAM_FADE_LONG_DOC_BLOCKS = 24;
export const STREAM_FADE_LONG_DOC_FRAME_MS = 32;
/** Above this block count skip per-frame document bridging so very long reports stay crisp. */
export const STREAM_FADE_MAX_DOC_BLOCKS = 80;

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

/**
 * Standard CSS/Motion `ease-out` curve (`cubic-bezier(0, 0, 0.58, 1)`).
 * Solved with 4 Newton iterations on x(u) = 3(1-u)^2 u x1 + 3(1-u) u^2 x2 + u^3
 * with x1=0, y1=0, x2=0.58, y2=1.
 */
export function streamFadeEaseOut(raw: number): number {
  if (raw <= 0) return 0;
  if (raw >= 1) return 1;
  const x2 = 0.58;
  // x(u) = 3*(1-u)*u^2*x2 + u^3 = (1 - 3*x2)*u^3 + 3*x2*u^2
  const a = 1 - 3 * x2;
  const b = 3 * x2;
  let u = raw;
  for (let i = 0; i < 4; i++) {
    const x = (a * u + b) * u * u - raw;
    const dx = (3 * a * u + 2 * b) * u;
    if (Math.abs(dx) < 1e-6) break;
    u = Math.min(1, Math.max(0, u - x / dx));
  }
  // y(u) = 3*(1-u)*u^2*1 + u^3 = 3*u^2 - 2*u^3
  return Math.min(1, Math.max(0, (3 - 2 * u) * u * u));
}

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(255, Math.max(0, Math.round(value)));
}

function hexByte(value: number): string {
  return clampByte(value).toString(16).padStart(2, '0');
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

export interface StreamTextFadeTracker {
  sync(nextText: string, enabled: boolean, now: number, identity?: string): boolean;
  sample(now: number): StreamFadeRun[];
  hasActive(now: number): boolean;
  reset(): void;
}

/**
 * Pure incremental suffix fade tracker matching Electron `MotionStreamText`:
 * - Initial visible text stays opaque; only appended suffixes animate.
 * - Suffixes split into 4-grapheme groups with 160ms easeOut and 8ms stagger (max 80ms).
 * - Active tail is bounded to 24 groups; bursts compact older overflow immediately.
 * - Identity change, completion, authoritative replacement, reduced motion, or reset settle at once.
 */
export function createStreamTextFadeTracker(): StreamTextFadeTracker {
  let identity: string | undefined;
  let initialized = false;
  let seenText = '';
  let groups: StreamFadeGroup[] = [];

  const prune = (now: number) => {
    if (!groups.length) return;
    let firstLive = 0;
    while (firstLive < groups.length && now >= groups[firstLive]!.startAt + groups[firstLive]!.duration) {
      firstLive++;
    }
    if (firstLive > 0) groups = groups.slice(firstLive);
  };

  const enqueueDelta = (deltaStart: number, delta: string, now: number) => {
    if (!delta) return;
    const graphemes = splitGraphemes(delta);
    if (!graphemes.length) return;
    const maxAnimatedGraphemes = STREAM_FADE_MAX_GROUPS * STREAM_FADE_GRAPHEMES_PER_GROUP;
    const animatedStart = Math.max(0, graphemes.length - maxAnimatedGraphemes);
    let offset = deltaStart;
    for (let i = 0; i < animatedStart; i++) offset += graphemes[i]!.length;

    const added: StreamFadeGroup[] = [];
    for (let i = animatedStart, groupIndex = 0; i < graphemes.length; i += STREAM_FADE_GRAPHEMES_PER_GROUP, groupIndex++) {
      let groupLen = 0;
      const endIndex = Math.min(graphemes.length, i + STREAM_FADE_GRAPHEMES_PER_GROUP);
      for (let j = i; j < endIndex; j++) groupLen += graphemes[j]!.length;
      if (groupLen <= 0) continue;
      const delay = Math.min(groupIndex * STREAM_FADE_STAGGER_MS, STREAM_FADE_MAX_DELAY_MS);
      added.push({
        start: offset,
        end: offset + groupLen,
        startAt: now + delay,
        duration: STREAM_FADE_DURATION_MS,
      });
      offset += groupLen;
    }
    if (!added.length) return;
    if (groups.length + added.length > STREAM_FADE_MAX_GROUPS) {
      const keep = Math.max(0, STREAM_FADE_MAX_GROUPS - added.length);
      groups = keep > 0 ? [...groups.slice(groups.length - keep), ...added] : added;
    } else {
      groups = [...groups, ...added];
    }
  };

  return {
    sync(nextText: string, enabled: boolean, now: number, nextIdentity?: string): boolean {
      if (nextIdentity !== identity) {
        identity = nextIdentity;
        initialized = true;
        seenText = nextText;
        groups = [];
        return false;
      }
      if (!enabled) {
        initialized = true;
        seenText = nextText;
        groups = [];
        return false;
      }
      if (!initialized) {
        initialized = true;
        seenText = nextText;
        groups = [];
        return false;
      }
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
        const alphaByte = clampByte(streamFadeEaseOut(progress) * 255);
        if (alphaByte >= 255) continue;
        const prev = runs.at(-1);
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
  color: RgbaColor,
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
        color: formatColorWithFadeAlpha(color, r.alphaByte),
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

  const state = { cursor: 0 };

  const mapInlines = (inlines: TextViewInline[], activeColor: RgbaColor): TextViewInline[] => {
    let changed = false;
    const out: TextViewInline[] = [];
    for (let i = 0; i < inlines.length; i++) {
      const inline = inlines[i]!;
      if (inline.type === 'text') {
        const start = state.cursor;
        const len = inline.text.length;
        state.cursor += len;
        if (len > 0 && state.cursor > minStart && start < maxEnd) {
          const split = splitTextByRuns(inline.text, start, runs, activeColor);
          if (split) {
            changed = true;
            for (let s = 0; s < split.length; s++) out.push(split[s]!);
            continue;
          }
        }
        out.push(inline);
        continue;
      }
      if (inline.type === 'link') {
        const nextContent = mapInlines(inline.content, palette.link);
        if (nextContent !== inline.content) {
          changed = true;
          out.push({ ...inline, content: nextContent });
        } else {
          out.push(inline);
        }
        continue;
      }
      if (inline.type === 'textStyle') {
        const explicitColor = parseFadeColor(inline.color) ?? activeColor;
        const nextContent = mapInlines(inline.content, explicitColor);
        if (nextContent !== inline.content) {
          changed = true;
          out.push({ ...inline, content: nextContent });
        } else {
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
        const nextContent = mapInlines(inline.content, activeColor);
        if (nextContent !== inline.content) {
          changed = true;
          out.push({ ...inline, content: nextContent });
        } else {
          out.push(inline);
        }
        continue;
      }
      out.push(inline);
    }
    return changed ? out : inlines;
  };

  const mapBlock = (block: TextViewBlock): TextViewBlock => {
    switch (block.type) {
      case 'paragraph':
      case 'heading': {
        const content = mapInlines(block.content, palette.text);
        return content === block.content ? block : { ...block, content };
      }
      case 'blockquote': {
        const children = mapBlocks(block.children);
        return children === block.children ? block : { ...block, children };
      }
      case 'details': {
        const summary = mapInlines(block.summary, palette.text);
        const children = mapBlocks(block.children);
        return summary === block.summary && children === block.children ? block : { ...block, summary, children };
      }
      case 'list': {
        let changed = false;
        const items = block.items.map(item => {
          const children = mapBlocks(item.children);
          if (children !== item.children) {
            changed = true;
            return { ...item, children };
          }
          return item;
        });
        return changed ? { ...block, items } : block;
      }
      case 'table': {
        let changed = false;
        const head = block.head.map(cell => {
          const content = mapInlines(cell.content, palette.text);
          if (content !== cell.content) {
            changed = true;
            return { ...cell, content };
          }
          return cell;
        });
        const rows = block.rows?.map(row => {
          let rowChanged = false;
          const nextRow = row.map(cell => {
            const content = mapInlines(cell.content, palette.text);
            if (content !== cell.content) {
              rowChanged = true;
              return { ...cell, content };
            }
            return cell;
          });
          if (rowChanged) changed = true;
          return rowChanged ? nextRow : row;
        });
        return changed ? { ...block, head, rows } : block;
      }
      default:
        return block;
    }
  };

  const mapBlocks = (blocks: TextViewBlock[]): TextViewBlock[] => {
    let changed = false;
    const next = blocks.map(block => {
      const mapped = mapBlock(block);
      if (mapped !== block) changed = true;
      return mapped;
    });
    return changed ? next : blocks;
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
  const out: PlainTextFadeSegment[] = [];
  let cursor = 0;
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i]!;
    const start = Math.max(cursor, r.start);
    const end = Math.min(text.length, r.end);
    if (start > cursor) out.push({ text: text.slice(cursor, start) });
    if (end > start) {
      out.push({ text: text.slice(start, end), color: formatColorWithFadeAlpha(color, r.alphaByte) });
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
