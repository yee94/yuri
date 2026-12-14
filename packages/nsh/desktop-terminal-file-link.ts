import type { Bounds } from 'nsh';

export type TerminalCellPressPayload = {
  row: number;
  col: number;
  lineText: string;
  cellWidth: number;
  lineHeight: number;
  positionX: number;
  positionY: number;
  pageX: number;
  pageY: number;
  clicks: number;
  platformMod: boolean;
  controlMod: boolean;
  altMod: boolean;
  shiftMod: boolean;
  alternateScreen: boolean;
  osc7Cwd?: string | null;
};

export type TerminalCellHoverPayload = {
  termId: number;
  active: boolean;
  row: number;
  col: number;
  lineText: string;
  alternateScreen: boolean;
  osc7Cwd?: string | null;
};

export type TerminalPathCandidate = {
  index: number;
  raw: string;
  display: string;
  startCol: number;
  endCol: number;
  line?: number;
  column?: number;
};

export type ResolvedTerminalFileTarget = {
  tabId: string;
  cwd: string;
  path: string;
  relativePath: string;
  displayLabel: string;
  kind: 'file' | 'directory';
  line?: number;
  column?: number;
  anchor: Bounds;
};

type IndexedChar = {
  char: string;
  utf16Start: number;
  utf16End: number;
  colStart: number;
  colEnd: number;
};

const MAX_CANDIDATES = 8;
const MAX_TOKEN_LEN = 512;

/** Approximate terminal cell width (2 for CJK / fullwidth / emoji, 0 for combining marks, 1 otherwise). */
export function terminalCharCellWidth(cp: number): number {
  if (cp === 0 || cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // Combining diacritical marks & variation selectors / ZWJ
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x200d
  ) {
    return 0;
  }
  // CJK, Hangul, Fullwidth forms, Emoji ranges
  if (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0x303e) ||
      (cp >= 0x3040 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  ) {
    return 2;
  }
  return 1;
}

function indexLineCells(lineText: string): IndexedChar[] {
  const out: IndexedChar[] = [];
  let col = 0;
  for (let i = 0; i < lineText.length; ) {
    const cp = lineText.codePointAt(i)!;
    const len = cp > 0xffff ? 2 : 1;
    const width = terminalCharCellWidth(cp);
    out.push({
      char: lineText.slice(i, i + len),
      utf16Start: i,
      utf16End: i + len,
      colStart: col,
      colEnd: col + width,
    });
    col += width;
    i += len;
  }
  return out;
}

function findCharIndexAtCol(cells: readonly IndexedChar[], col: number): number {
  if (cells.length === 0 || col < 0) return -1;
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i]!;
    if (cell.colEnd > cell.colStart && col >= cell.colStart && col < cell.colEnd) {
      return i;
    }
  }
  return -1;
}

function colRangeForUtf16Span(
  cells: readonly IndexedChar[],
  utf16Start: number,
  utf16End: number,
): { startCol: number; endCol: number } | null {
  let startCol = -1;
  let endCol = -1;
  for (let i = 0; i < cells.length; i += 1) {
    const c = cells[i]!;
    if (c.utf16End <= utf16Start) continue;
    if (c.utf16Start >= utf16End) break;
    if (startCol < 0) startCol = c.colStart;
    endCol = Math.max(endCol, c.colEnd);
  }
  if (startCol < 0 || endCol <= startCol) return null;
  return { startCol, endCol };
}

function isWhitespaceChar(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\u00a0';
}

const LEADING_WRAP = new Set(['(', '[', '{', '<', '"', "'", '`', ',']);
const TRAILING_WRAP = new Set([')', ']', '}', '>', '"', "'", '`', ',', ';', '!']);
const LS_CLASSIFIER_SUFFIX = new Set(['*', '@', '|', '=']);

function isIgnoredToken(raw: string): boolean {
  if (!raw || raw.length > MAX_TOKEN_LEN) return true;
  if (raw === '.' || raw === '..' || raw === '/' || raw === '~') return true;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) return true;
  if (/^\d+$/.test(raw)) return true;
  if (/^[-+*=|&;:$%#>~]+$/.test(raw)) return true;
  // Common `ls -la` permission modes like drwxr-xr-x, -rw-r--r--@, lrwxr-xr-x
  if (/^[dlcbps-][rwxstST-]{9}[@+.]?$/.test(raw)) return true;
  return false;
}

function parseRawLocation(input: string): {
  raw: string;
  line?: number;
  column?: number;
} {
  // Match `path/to/file.ts:42:10` or `path/to/file.ts:42` (safe with Windows `C:\foo\bar.ts:42:10`)
  const colonMatch = /^(.*?):(\d+)(?::(\d+))?$/.exec(input);
  if (colonMatch && colonMatch[1] && !/^[a-zA-Z]$/.test(colonMatch[1])) {
    const candidate = colonMatch[1];
    const line = Number.parseInt(colonMatch[2]!, 10);
    const column = colonMatch[3] ? Number.parseInt(colonMatch[3], 10) : undefined;
    if (Number.isFinite(line) && line > 0) {
      return { raw: candidate, line, ...(column && Number.isFinite(column) && column > 0 ? { column } : {}) };
    }
  }
  // Match `path/to/file.ts(42,10)` or `path/to/file.ts(42)`
  const parenMatch = /^(.*?)\((\d+)(?:,(\d+))?\)$/.exec(input);
  if (parenMatch && parenMatch[1]) {
    const candidate = parenMatch[1];
    const line = Number.parseInt(parenMatch[2]!, 10);
    const column = parenMatch[3] ? Number.parseInt(parenMatch[3], 10) : undefined;
    if (Number.isFinite(line) && line > 0) {
      return { raw: candidate, line, ...(column && Number.isFinite(column) && column > 0 ? { column } : {}) };
    }
  }
  return { raw: input };
}

function trimWrapperSpan(
  lineText: string,
  start: number,
  end: number,
): { start: number; end: number } {
  let s = start;
  let e = end;
  while (s < e && isWhitespaceChar(lineText[s]!)) s += 1;
  while (e > s && isWhitespaceChar(lineText[e - 1]!)) e -= 1;
  while (s < e && LEADING_WRAP.has(lineText[s]!)) s += 1;
  while (e > s && TRAILING_WRAP.has(lineText[e - 1]!)) e -= 1;
  // Strip single trailing colon when it is not a Windows drive root (`C:`)
  while (e > s && lineText[e - 1] === ':' && !(e - s === 2 && /[a-zA-Z]/.test(lineText[s]!))) e -= 1;
  return { start: s, end: e };
}

/**
 * Extracts ordered candidate file/directory paths around a clicked terminal column.
 * Runs strictly on-demand for a single clicked line (never on terminal output hot paths).
 */
export function extractTerminalPathCandidates(
  lineText: string,
  col: number,
): TerminalPathCandidate[] {
  if (!lineText || col < 0) return [];
  const cells = indexLineCells(lineText);
  const hitIdx = findCharIndexAtCol(cells, col);
  if (hitIdx < 0) return [];
  if (isWhitespaceChar(cells[hitIdx]!.char)) return [];

  const hitUtf16 = cells[hitIdx]!.utf16Start;
  const results: TerminalPathCandidate[] = [];
  const seen = new Set<string>();

  const pushSpan = (
    rawStart: number,
    rawEnd: number,
    options?: { allowClassifierStrip?: boolean; allowGitPrefixStrip?: boolean },
  ) => {
    if (results.length >= MAX_CANDIDATES) return;
    const trimmed = trimWrapperSpan(lineText, rawStart, rawEnd);
    if (trimmed.end <= trimmed.start) return;
    const display = lineText.slice(trimmed.start, trimmed.end);
    const colRange = colRangeForUtf16Span(cells, trimmed.start, trimmed.end);
    if (!colRange) return;

    const addParsed = (textValue: string) => {
      if (results.length >= MAX_CANDIDATES) return;
      const parsed = parseRawLocation(textValue);
      const raw = parsed.raw.trim();
      if (isIgnoredToken(raw)) return;
      const dedupeKey = `${raw}\0${parsed.line ?? ''}\0${parsed.column ?? ''}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      results.push({
        index: results.length,
        raw,
        display,
        startCol: colRange.startCol,
        endCol: colRange.endCol,
        ...(parsed.line !== undefined ? { line: parsed.line } : {}),
        ...(parsed.column !== undefined ? { column: parsed.column } : {}),
      });
    };

    addParsed(display);

    // `ls -F` / `ls -G` appends *, @, |, = to executables/symlinks/pipes/sockets
    if (
      options?.allowClassifierStrip !== false &&
      display.length > 1 &&
      LS_CLASSIFIER_SUFFIX.has(display[display.length - 1]!)
    ) {
      addParsed(display.slice(0, -1));
    }

    // `git diff` outputs `a/path/to/file` or `b/path/to/file`
    if (
      options?.allowGitPrefixStrip !== false &&
      (display.startsWith('a/') || display.startsWith('b/')) &&
      display.length > 2
    ) {
      addParsed(display.slice(2));
    }
  };

  // 1. Quoted span enclosing the clicked character (e.g. `"My File.md"`, `'dir/name.ts'`)
  for (const quote of ['"', "'", '`'] as const) {
    const left = lineText.lastIndexOf(quote, hitUtf16);
    if (left >= 0) {
      const right = lineText.indexOf(quote, hitUtf16 + 1);
      if (right > left + 1 && right - left <= MAX_TOKEN_LEN) {
        const inner = lineText.slice(left + 1, right);
        if (!inner.includes('\n') && !inner.includes('\t')) {
          pushSpan(left + 1, right);
        }
      }
    }
  }

  // 2. `ls -l` / `ls -la` filename tail (supports filenames with spaces and `name -> target`)
  const lsLongMatch =
    /^([dlcbps-][rwxstST-]{9}[@+.]?\s+\d+\s+\S+\s+\S+\s+[\d.,]+[KMGTPBkmgtpb]?\s+(?:[A-Z][a-z]{2}\s+\d{1,2}\s+(?:\d{1,2}:\d{2}|\d{4})|\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}|\d{1,2}\s+[A-Z][a-z]{2}\s+(?:\d{1,2}:\d{2}|\d{4}))\s+)(.+)$/.exec(
      lineText,
    );
  if (lsLongMatch) {
    const nameStart = lsLongMatch[1]!.length;
    if (hitUtf16 >= nameStart) {
      const arrowIdx = lineText.indexOf(' -> ', nameStart);
      if (arrowIdx >= nameStart) {
        if (hitUtf16 < arrowIdx) {
          pushSpan(nameStart, arrowIdx);
        } else if (hitUtf16 >= arrowIdx + 4) {
          pushSpan(arrowIdx + 4, lineText.length);
        }
      } else {
        pushSpan(nameStart, lineText.length);
      }
    }
  }

  // 3. Whitespace-delimited token enclosing the click (fastest, most common hit)
  let wsStart = hitUtf16;
  while (wsStart > 0 && !isWhitespaceChar(lineText[wsStart - 1]!)) wsStart -= 1;
  let wsEnd = hitUtf16 + 1;
  while (wsEnd < lineText.length && !isWhitespaceChar(lineText[wsEnd]!)) wsEnd += 1;
  pushSpan(wsStart, wsEnd);

  // 4. `ls` multi-column segment bounded by >=2 spaces or tabs (captures spaced filenames like `My Notes.md`)
  let colStart = hitUtf16;
  while (colStart > 0) {
    const ch = lineText[colStart - 1]!;
    if (ch === '\t') break;
    if (ch === ' ' && colStart >= 2 && lineText[colStart - 2] === ' ') break;
    colStart -= 1;
  }
  let colEnd = hitUtf16 + 1;
  while (colEnd < lineText.length) {
    const ch = lineText[colEnd]!;
    if (ch === '\t') break;
    if (ch === ' ' && colEnd + 1 < lineText.length && lineText[colEnd + 1] === ' ') break;
    colEnd += 1;
  }
  if (colStart < wsStart || colEnd > wsEnd) {
    pushSpan(colStart, colEnd);
  }

  return results;
}

/** Computes the page-space bounding rectangle of the clicked token for `<Overlay anchor={...} />`. */
export function computeTerminalTokenAnchor(
  event: Pick<TerminalCellPressPayload, 'pageX' | 'pageY' | 'positionX' | 'positionY' | 'cellWidth' | 'lineHeight'>,
  candidate: Pick<TerminalPathCandidate, 'startCol' | 'endCol'>,
): Bounds {
  const cellWidth = Number.isFinite(event.cellWidth) && event.cellWidth > 0 ? event.cellWidth : 7.5;
  const lineHeight = Number.isFinite(event.lineHeight) && event.lineHeight > 0 ? event.lineHeight : 18;
  const rowLeft = event.pageX - event.positionX;
  const rowTop = event.pageY - event.positionY;
  const spanCols = Math.max(1, candidate.endCol - candidate.startCol);
  return {
    origin: {
      x: rowLeft + candidate.startCol * cellWidth,
      y: rowTop,
    },
    size: {
      width: spanCols * cellWidth,
      height: lineHeight,
    },
  };
}
