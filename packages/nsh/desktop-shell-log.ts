import { shake } from 'radashi';
import { record, text, unwrap } from './model';

export type ShellLogStatus = 'running' | 'exited' | 'cancelled' | 'error' | 'unavailable';

export type DesktopShellSummary = Readonly<{
  id: string;
  directory: string;
  command: string;
  cwd: string;
  status: ShellLogStatus;
  exitCode: number | null;
  pid: number | null;
  startedAt: number | null;
  completedAt: number | null;
  sessionID: string;
  fallbackOutput?: string;
}>;

export type ShellLogSnapshotMeta = Readonly<{
  status: ShellLogStatus;
  command: string;
  cwd: string;
  exitCode: number | null;
  pid: number | null;
  startedAt: number | null;
  completedAt: number | null;
  cursor: number;
  size: number;
  truncated: boolean;
  error?: string;
}>;

export type ShellLogRequestFn = (path: string, method?: string, body?: unknown) => Promise<unknown>;

const CATCHUP_PAGE_LIMIT = 262_144; // 256 KB per page for fast history catch-up
const MAX_CATCHUP_PAGES = 16; // Up to 4 MB instant drain per pass
const LIVE_POLL_INTERVAL_MS = 450;
const ERROR_RETRY_INTERVAL_MS = 2_000;

/**
 * Captured stdout/stderr from OpenCode shell files uses LF (`\n`) rather than PTY CRLF (`\r\n`).
 * Convert bare `\n` to `\r\n` while keeping existing `\r\n` and `\r` progress-bar updates intact,
 * including across chunk boundaries where the previous chunk ended with `\r`.
 */
export function shellLogNewlines(chunk: string, previousEndsWithCR = false): string {
  if (!chunk) return '';
  return chunk.replace(/\n/g, (newline, offset: number) =>
    (offset === 0 ? previousEndsWithCR : chunk[offset - 1] === '\r') ? newline : '\r\n',
  );
}

const ANSI_RESET = '\x1b[0m';
const ANSI_BOLD = '\x1b[1m';
const ANSI_DIM = '\x1b[2m';
const ANSI_BOLD_RED = '\x1b[1;31m';
const ANSI_GREEN = '\x1b[32m';
const ANSI_BOLD_GREEN = '\x1b[1;32m';
const ANSI_YELLOW = '\x1b[33m';
const ANSI_DIM_YELLOW = '\x1b[2;33m';
const ANSI_CYAN = '\x1b[36m';
const ANSI_BOLD_CYAN = '\x1b[1;36m';
const ANSI_UNDERLINE_CYAN = '\x1b[4;36m';

const TEST_SUMMARY_COUNT_RE = /(\d+\s+)(passed|failed|skipped|todo)/gi;
const FILE_PATH_PARTS_RE = /^((?:\.{1,2}\/|\/)?(?:[\w@.-]+\/)+)([\w.-]+\.[\w]+)(:\d+(?::\d+)?)?$/;

const SHELL_LOG_TOKEN_RE = new RegExp(
  [
    // 1. Workspace / Vitest project tag: |@yuriai/nsh|
    '(\\|@?[\\w./-]+\\|)',
    // 2. URL
    '(https?:\\/\\/[^\\s"\'<>)]+)',
    // 3. Relative/absolute source file path with optional :line:col
    '((?:\\.{1,2}\\/|\\/)?(?:[\\w@.-]+\\/)+[\\w.-]+\\.(?:tsx?|mts|cts|jsx?|mjs|cjs|rs|py|go|java|kt|swift|cc?|cpp|hpp|h|json|toml|ya?ml|mdx?|css|scss|html|sql|sh|zsh|bash)(?::\\d+(?::\\d+)?)?)',
    // 4. Test runner parenthesized counts: (0 test), (134 tests | 134 skipped), (9 tests | 9 failed)
    '(\\((?:\\d+\\s+tests?(?:\\s*\\|\\s*\\d+\\s+(?:passed|failed|skipped|todo))*)\\))',
    // 5. Standalone test status counts: 3 passed, 9 failed, 134 skipped
    '(\\b\\d+\\s+(?:passed|failed|skipped|todo)\\b)',
    // 6. Errors & fatal keywords
    '(\\b(?:error\\[E\\d+\\]|(?:Type|Reference|Syntax|Range|Assertion|Eval|URI)Error|FATAL|ERR!|ERROR|FAILED|FAIL)\\b)',
    // 7. Warnings
    '(\\b(?:WARNING|WARN)\\b)',
    // 8. Info / Runner / Debug tags
    '(\\b(?:RUN|INFO|DEBUG)\\b)',
    // 9. Success / Build stages
    '(\\b(?:PASSED|PASS|Compiling|Finished|Built)\\b)',
    // 10. Status glyphs (Vitest / Bun / Cargo / Jest)
    '((?:^|\\s)[✓✔×✗✘❯▸↓○⊘](?=\\s|$))',
    // 11. ISO timestamp
    '(\\b\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:?\\d{2})?\\b)',
    // 12. Semver tag: v4.1.11
    '(\\bv\\d+\\.\\d+\\.\\d+(?:-[\\w.]+)?\\b)',
    // 13. Timings: 3ms, 111870ms, 1.47s
    '(\\b\\d+(?:\\.\\d+)?(?:ms|µs|us|ns)\\b|\\b\\d+\\.\\d+s\\b)',
  ].join('|'),
  'g',
);

function highlightTestSummaryParens(parens: string): string {
  const inner = parens.slice(1, -1);
  const colored = inner.replace(TEST_SUMMARY_COUNT_RE, (_m, num: string, kind: string) => {
    const k = kind.toLowerCase();
    const color = k === 'failed' ? ANSI_BOLD_RED : k === 'passed' ? ANSI_GREEN : ANSI_YELLOW;
    return `${ANSI_RESET}${color}${num}${kind}${ANSI_RESET}${ANSI_DIM}`;
  });
  return `${ANSI_DIM}(${colored})${ANSI_RESET}`;
}

function highlightInlineTokens(segment: string): string {
  SHELL_LOG_TOKEN_RE.lastIndex = 0;
  return segment.replace(
    SHELL_LOG_TOKEN_RE,
    (
      match,
      pkgTag,
      url,
      filePath,
      testParens,
      testCount,
      errWord,
      warnWord,
      infoWord,
      passWord,
      glyphMatch,
      isoTime,
      semver,
      duration,
    ) => {
      if (pkgTag) {
        const inner = (pkgTag as string).slice(1, -1);
        return `${ANSI_DIM}|${ANSI_RESET}${ANSI_CYAN}${inner}${ANSI_RESET}${ANSI_DIM}|${ANSI_RESET}`;
      }
      if (url) {
        return `${ANSI_UNDERLINE_CYAN}${url}${ANSI_RESET}`;
      }
      if (filePath) {
        const parts = FILE_PATH_PARTS_RE.exec(filePath as string);
        if (!parts) return `${ANSI_CYAN}${filePath}${ANSI_RESET}`;
        const dir = parts[1] ?? '';
        const base = parts[2] ?? '';
        const loc = parts[3] ?? '';
        return `${ANSI_DIM}${dir}${ANSI_RESET}${ANSI_BOLD}${base}${ANSI_RESET}${loc ? `${ANSI_YELLOW}${loc}${ANSI_RESET}` : ''}`;
      }
      if (testParens) {
        return highlightTestSummaryParens(testParens as string);
      }
      if (testCount) {
        const lower = (testCount as string).toLowerCase();
        const color = lower.includes('failed')
          ? ANSI_BOLD_RED
          : lower.includes('passed')
            ? ANSI_GREEN
            : ANSI_YELLOW;
        return `${color}${testCount}${ANSI_RESET}`;
      }
      if (errWord) {
        return `${ANSI_BOLD_RED}${errWord}${ANSI_RESET}`;
      }
      if (warnWord) {
        return `${ANSI_YELLOW}${warnWord}${ANSI_RESET}`;
      }
      if (infoWord) {
        if (infoWord === 'RUN') return `${ANSI_BOLD_CYAN}${infoWord}${ANSI_RESET}`;
        if (infoWord === 'DEBUG') return `${ANSI_DIM}${infoWord}${ANSI_RESET}`;
        return `${ANSI_CYAN}${infoWord}${ANSI_RESET}`;
      }
      if (passWord) {
        return `${ANSI_GREEN}${passWord}${ANSI_RESET}`;
      }
      if (glyphMatch) {
        const raw = glyphMatch as string;
        const glyph = raw.slice(-1);
        const lead = raw.slice(0, -1);
        const color =
          glyph === '✓' || glyph === '✔'
            ? ANSI_BOLD_GREEN
            : glyph === '×' || glyph === '✗' || glyph === '✘'
              ? ANSI_BOLD_RED
              : glyph === '❯' || glyph === '▸'
                ? ANSI_YELLOW
                : ANSI_DIM_YELLOW;
        return `${lead}${color}${glyph}${ANSI_RESET}`;
      }
      if (isoTime) {
        return `${ANSI_DIM}${isoTime}${ANSI_RESET}`;
      }
      if (semver) {
        return `${ANSI_CYAN}${semver}${ANSI_RESET}`;
      }
      if (duration) {
        return `${ANSI_DIM}${duration}${ANSI_RESET}`;
      }
      return match;
    },
  );
}

/**
 * Adds restrained, VS Code / Vitest-style ANSI highlighting to plain-text background shell lines
 * (when OpenCode ran the command over a non-TTY pipe without ANSI colors). Lines that already
 * contain ESC (`\x1b`) are returned untouched so native ANSI output is preserved verbatim.
 */
export function highlightPlainShellLine(line: string): string {
  if (!line || line.includes('\x1b')) return line;
  if (line.startsWith('diff --git ')) {
    return `${ANSI_BOLD_CYAN}${line}${ANSI_RESET}`;
  }
  const hunk = /^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)(.*)$/.exec(line);
  if (hunk) {
    return `${ANSI_CYAN}${hunk[1]}${ANSI_RESET}${hunk[2] ? `${ANSI_DIM}${hunk[2]}${ANSI_RESET}` : ''}`;
  }
  const cmdPrompt = /^(\s*)\$ (.+)$/.exec(line);
  if (cmdPrompt) {
    return `${cmdPrompt[1]}${ANSI_DIM}$${ANSI_RESET} ${highlightInlineTokens(cmdPrompt[2]!)}`;
  }
  return highlightInlineTokens(line);
}

/**
 * Streaming formatter for background shell output:
 * - Preserves native ANSI streams verbatim (zero mutation once ESC is seen).
 * - Converts LF -> CRLF cleanly across chunk boundaries.
 * - Applies semantic ANSI syntax highlighting to plain-text lines without duplicating wrapped rows.
 */
export function createShellLogFormatter() {
  let hasNativeAnsi = false;
  let endsWithCR = false;
  let lineBuf = '';
  let renderedPartial = false;
  let partialTooLong = false;

  const MAX_INPLACE_PARTIAL_LEN = 78;

  return {
    push(raw: string): string {
      if (!raw) return '';
      if (hasNativeAnsi || raw.includes('\x1b')) {
        hasNativeAnsi = true;
        lineBuf = '';
        renderedPartial = false;
        partialTooLong = false;
        const formatted = shellLogNewlines(raw, endsWithCR);
        endsWithCR = raw.endsWith('\r');
        return formatted;
      }

      let out = '';
      let i = 0;

      // Handle cross-chunk CRLF where previous chunk ended with '\r' and this chunk starts with '\n'
      if (endsWithCR) {
        endsWithCR = false;
        if (raw[0] === '\n') {
          if (renderedPartial && !partialTooLong) {
            out += `\r\x1b[2K${highlightPlainShellLine(lineBuf)}\r\n`;
          } else if (renderedPartial && partialTooLong) {
            out += '\r\n';
          } else {
            out += `${highlightPlainShellLine(lineBuf)}\r\n`;
          }
          lineBuf = '';
          renderedPartial = false;
          partialTooLong = false;
          i = 1;
        } else {
          // Bare CR progress-bar overwrite from previous chunk
          if (lineBuf.length > 0 && !renderedPartial) {
            out += highlightPlainShellLine(lineBuf);
          }
          out += '\r';
          lineBuf = '';
          renderedPartial = false;
          partialTooLong = false;
        }
      }

      let segStart = i;
      while (i < raw.length) {
        const ch = raw[i];
        if (ch === '\n') {
          const seg = raw.slice(segStart, i);
          const fullLine = lineBuf + seg;
          if (renderedPartial && !partialTooLong) {
            out += `\r\x1b[2K${highlightPlainShellLine(fullLine)}\r\n`;
          } else if (renderedPartial && partialTooLong) {
            out += `${highlightPlainShellLine(seg)}\r\n`;
          } else {
            out += `${highlightPlainShellLine(fullLine)}\r\n`;
          }
          lineBuf = '';
          renderedPartial = false;
          partialTooLong = false;
          i += 1;
          segStart = i;
          continue;
        }
        if (ch === '\r') {
          const seg = raw.slice(segStart, i);
          if (i + 1 < raw.length) {
            if (raw[i + 1] === '\n') {
              const fullLine = lineBuf + seg;
              if (renderedPartial && !partialTooLong) {
                out += `\r\x1b[2K${highlightPlainShellLine(fullLine)}\r\n`;
              } else if (renderedPartial && partialTooLong) {
                out += `${highlightPlainShellLine(seg)}\r\n`;
              } else {
                out += `${highlightPlainShellLine(fullLine)}\r\n`;
              }
              lineBuf = '';
              renderedPartial = false;
              partialTooLong = false;
              i += 2;
              segStart = i;
              continue;
            }
            // Bare CR followed by more text in same chunk (progress bar)
            const fullLine = lineBuf + seg;
            if (renderedPartial && !partialTooLong) {
              out += `\r\x1b[2K${highlightPlainShellLine(fullLine)}\r`;
            } else if (renderedPartial && partialTooLong) {
              out += `${highlightPlainShellLine(seg)}\r`;
            } else {
              out += `${highlightPlainShellLine(fullLine)}\r`;
            }
            lineBuf = '';
            renderedPartial = false;
            partialTooLong = false;
            i += 1;
            segStart = i;
            continue;
          }
          // Trailing '\r' at very end of chunk: defer until next chunk to see if '\n' follows
          lineBuf += seg;
          endsWithCR = true;
          i += 1;
          segStart = i;
          break;
        }
        i += 1;
      }

      if (segStart < raw.length) {
        const tail = raw.slice(segStart);
        const nextBuf = lineBuf + tail;
        if (!partialTooLong && nextBuf.length <= MAX_INPLACE_PARTIAL_LEN) {
          out += `${renderedPartial ? '\r\x1b[2K' : ''}${highlightPlainShellLine(nextBuf)}`;
          lineBuf = nextBuf;
          renderedPartial = true;
        } else {
          // Avoid \r\x1b[2K on long lines that may wrap across multiple terminal rows
          out += highlightPlainShellLine(tail);
          lineBuf = nextBuf;
          renderedPartial = true;
          partialTooLong = true;
        }
      }

      return out;
    },
    reset() {
      hasNativeAnsi = false;
      endsWithCR = false;
      lineBuf = '';
      renderedPartial = false;
      partialTooLong = false;
    },
  };
}

export function summarizeShellCommand(command: string, fallback = 'Agent Shell'): string {
  const firstLine = command
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);
  if (!firstLine) return fallback;
  const compact = firstLine.replace(/\s+/g, ' ');
  return compact.length > 42 ? `${compact.slice(0, 41)}…` : compact;
}

export function formatShellBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatShellDuration(
  startedAt: number | null,
  completedAt: number | null,
  nowMs = Date.now(),
): string {
  if (startedAt === null || !Number.isFinite(startedAt) || startedAt <= 0) return '';
  const end = completedAt !== null && Number.isFinite(completedAt) && completedAt >= startedAt
    ? completedAt
    : nowMs;
  const totalSec = Math.max(0, Math.floor((end - startedAt) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${String(remMins).padStart(2, '0')}m`;
}

function normalizeShellStatus(raw: unknown, exitCode: number | null): ShellLogStatus {
  const value = text(raw).toLowerCase();
  if (value === 'running' || value === 'busy' || value === 'pending' || value === 'started') return 'running';
  if (value === 'cancelled' || value === 'canceled' || value === 'aborted' || value === 'killed') return 'cancelled';
  if (value === 'error' || value === 'failed') return 'error';
  if (value === 'exited' || value === 'completed' || value === 'done' || value === 'stopped') return 'exited';
  if (exitCode !== null) return 'exited';
  return 'running';
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function unwrapPayload(raw: unknown): unknown {
  const r = record(raw);
  if (
    typeof r.status === 'number' &&
    Number.isInteger(r.status) &&
    r.status >= 100 &&
    r.status <= 599 &&
    Object.prototype.hasOwnProperty.call(r, 'body')
  ) {
    if (r.status < 200 || r.status >= 300) return undefined;
    return unwrap(r.body);
  }
  return unwrap(raw);
}

export function parseShellRecord(raw: unknown, fallbackDirectory: string): DesktopShellSummary | null {
  const row = record(unwrapPayload(raw));
  const id = text(row.id) || text(row.shellID);
  if (!id) return null;
  const meta = record(row.metadata);
  const time = record(row.time);
  const exitCode = numOrNull(row.exit) ?? numOrNull(row.exitCode) ?? numOrNull(row.exit_code);
  const status = normalizeShellStatus(row.status ?? row.state, exitCode);
  const cwd = text(row.cwd) || text(record(row.location).directory) || fallbackDirectory;
  const directory = text(record(row.location).directory) || text(row.directory) || fallbackDirectory || cwd;
  return {
    id,
    directory,
    command: text(row.command) || text(meta.command),
    cwd,
    status,
    exitCode,
    pid: numOrNull(row.pid),
    startedAt: numOrNull(time.started) ?? numOrNull(row.startedAt),
    completedAt: numOrNull(time.completed) ?? numOrNull(row.completedAt),
    sessionID: text(meta.sessionID) || text(row.sessionID),
  };
}

export function parseShellOutputPage(raw: unknown): {
  output: string;
  cursor: number;
  size: number;
  truncated: boolean;
} | null {
  const page = record(unwrapPayload(raw));
  if (typeof page.output !== 'string') return null;
  const cursor = typeof page.cursor === 'number' && Number.isFinite(page.cursor) ? Math.max(0, page.cursor) : 0;
  const size = typeof page.size === 'number' && Number.isFinite(page.size) ? Math.max(cursor, page.size) : cursor;
  return {
    output: page.output,
    cursor,
    size,
    truncated: page.truncated === true,
  };
}

export function buildShellInfoPath(id: string, directory: string): string {
  const q = directory ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : '';
  return `/api/shell/${encodeURIComponent(id)}${q}`;
}

export function buildShellOutputPath(id: string, directory: string, cursor: number, limit = CATCHUP_PAGE_LIMIT): string {
  const params: string[] = [];
  if (directory) params.push(`location%5Bdirectory%5D=${encodeURIComponent(directory)}`);
  params.push(`cursor=${Math.max(0, Math.trunc(cursor))}`);
  params.push(`limit=${Math.max(1024, Math.trunc(limit))}`);
  return `/api/shell/${encodeURIComponent(id)}/output?${params.join('&')}`;
}

function responseEnvelopeStatus(raw: unknown): number | null {
  const r = record(raw);
  if (
    typeof r.status === 'number' &&
    Number.isInteger(r.status) &&
    r.status >= 100 &&
    r.status <= 599 &&
    Object.prototype.hasOwnProperty.call(r, 'body')
  ) {
    return r.status;
  }
  return null;
}

export function isShellNotFoundError(err: unknown): boolean {
  if (err && typeof err === 'object' && 'status' in err && (err as { status?: unknown }).status === 404) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /\b404\b/i.test(message) || /\bnot[\s._-]*found\b/i.test(message);
}

export async function fetchWorkspaceShells(
  request: ShellLogRequestFn,
  directory: string,
): Promise<DesktopShellSummary[]> {
  const q = directory ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : '';
  const raw = unwrapPayload(await request(`/api/shell${q}`));
  const items = Array.isArray(raw) ? raw : [];
  const out: DesktopShellSummary[] = [];
  for (const item of items) {
    const parsed = parseShellRecord(item, directory);
    if (parsed) out.push(parsed);
  }
  return out;
}

export async function stopWorkspaceShell(
  request: ShellLogRequestFn,
  id: string,
  directory: string,
): Promise<boolean> {
  try {
    const raw = await request(buildShellInfoPath(id, directory), 'DELETE');
    const envelopeStatus = responseEnvelopeStatus(raw);
    if (envelopeStatus !== null && envelopeStatus !== 404 && (envelopeStatus < 200 || envelopeStatus >= 300)) {
      return false;
    }
    return true;
  } catch (err) {
    return isShellNotFoundError(err);
  }
}

export type ShellLogStreamController = Readonly<{
  reload: () => void;
  stop: () => Promise<boolean>;
  markExternalExit?: (info?: { status?: 'exited' | 'cancelled'; exitCode?: number | null }) => void;
  dispose: () => void;
}>;

/**
 * Eagerly drains all existing output for an OpenCode background shell from byte 0
 * (zero artificial inter-page sleep) and streams live incremental chunks while running.
 */
export function createDesktopShellLogStream(options: {
  id: string;
  directory: string;
  initialCommand?: string;
  fallbackOutput?: string;
  request: ShellLogRequestFn;
  onReset: () => void;
  onChunk: (formattedData: string) => void;
  onMeta: (meta: ShellLogSnapshotMeta) => void;
}): ShellLogStreamController {
  let disposed = false;
  let epoch = 0;
  let cursor = 0;
  let size = 0;
  let truncated = false;
  const formatter = createShellLogFormatter();
  let status: ShellLogStatus = 'running';
  let command = options.initialCommand ?? '';
  let cwd = options.directory;
  let exitCode: number | null = null;
  let pid: number | null = null;
  let startedAt: number | null = null;
  let completedAt: number | null = null;
  let fallbackWritten = false;
  let hasFetchedInfo = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let recheckAfterFlight = false;
  let stopPromise: Promise<boolean> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const emitMeta = (error?: string) => {
    options.onMeta(shake({
      status,
      command,
      cwd,
      exitCode,
      pid,
      startedAt,
      completedAt,
      cursor,
      size,
      truncated,
      error: error || undefined,
    }));
  };

  const finalizeTerminal = (nextStatus: 'cancelled' | 'exited', nextExitCode?: number | null) => {
    if (disposed) return;
    epoch += 1;
    clearTimer();
    inFlight = false;
    recheckAfterFlight = false;
    status = nextStatus;
    if (nextExitCode !== undefined && nextExitCode !== null) {
      exitCode = nextExitCode;
    }
    completedAt = completedAt ?? Date.now();
    emitMeta();
  };

  const schedule = (delayMs: number, runEpoch: number) => {
    clearTimer();
    if (disposed || runEpoch !== epoch) return;
    timer = setTimeout(() => {
      timer = null;
      void poll(runEpoch);
    }, Math.max(0, delayMs));
  };

  const poll = async (runEpoch: number) => {
    if (disposed || runEpoch !== epoch || inFlight) return;
    inFlight = true;
    recheckAfterFlight = false;
    try {
      // 1. Read shell status BEFORE draining output so we capture all bytes written prior to exit.
      const rawInfo = await options.request(buildShellInfoPath(options.id, options.directory));
      if (disposed || runEpoch !== epoch) return;
      const infoEnvelopeStatus = responseEnvelopeStatus(rawInfo);
      if (infoEnvelopeStatus !== null && (infoEnvelopeStatus < 200 || infoEnvelopeStatus >= 300)) {
        throw Object.assign(new Error(`HTTP ${infoEnvelopeStatus}: Shell info unavailable`), {
          status: infoEnvelopeStatus,
        });
      }
      const parsedInfo = parseShellRecord(rawInfo, options.directory);
      if (parsedInfo) {
        hasFetchedInfo = true;
        status = parsedInfo.status;
        if (parsedInfo.command) command = parsedInfo.command;
        if (parsedInfo.cwd) cwd = parsedInfo.cwd;
        exitCode = parsedInfo.exitCode;
        pid = parsedInfo.pid;
        startedAt = parsedInfo.startedAt;
        completedAt = parsedInfo.completedAt;
      }

      // 2. Eagerly drain all available pages up to MAX_CATCHUP_PAGES with zero delay so history renders instantly.
      let pages = 0;
      let more = true;
      while (more && pages < MAX_CATCHUP_PAGES) {
        if (disposed || runEpoch !== epoch) return;
        const rawPage = await options.request(
          buildShellOutputPath(options.id, options.directory, cursor, CATCHUP_PAGE_LIMIT),
        );
        if (disposed || runEpoch !== epoch) return;
        const pageEnvelopeStatus = responseEnvelopeStatus(rawPage);
        if (pageEnvelopeStatus !== null && (pageEnvelopeStatus < 200 || pageEnvelopeStatus >= 300)) {
          throw Object.assign(new Error(`HTTP ${pageEnvelopeStatus}: Shell output unavailable`), {
            status: pageEnvelopeStatus,
          });
        }
        const page = parseShellOutputPage(rawPage);
        if (!page) throw new Error('Shell output unavailable');

        if (page.output.length > 0) {
          const formatted = formatter.push(page.output);
          if (formatted) options.onChunk(formatted);
        }
        const progressed = page.cursor > cursor;
        cursor = Math.max(cursor, page.cursor);
        size = Math.max(size, page.size);
        truncated = truncated || page.truncated;
        pages += 1;
        more = progressed && cursor < size;
      }

      emitMeta();

      if (cursor < size) {
        // Still catching up past 4MB cap; yield 1 frame then continue immediately.
        schedule(16, runEpoch);
      } else if (status === 'running') {
        schedule(recheckAfterFlight ? 0 : LIVE_POLL_INTERVAL_MS, runEpoch);
      }
    } catch (err) {
      if (disposed || runEpoch !== epoch) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      // If the shell file was pruned (404) and we have fallback output from the chat transcript, show it cleanly.
      if (cursor === 0 && !fallbackWritten && options.fallbackOutput) {
        fallbackWritten = true;
        status = 'exited';
        formatter.reset();
        const formatted = formatter.push(options.fallbackOutput);
        size = options.fallbackOutput.length;
        cursor = size;
        if (formatted) options.onChunk(formatted);
        emitMeta();
        return;
      }
      if (isShellNotFoundError(err)) {
        if (cursor > 0 || hasFetchedInfo) {
          // Shell existed previously and has now been removed by OpenCode (external stop, eviction, or restart).
          status = status === 'running' ? 'exited' : status;
          completedAt = completedAt ?? Date.now();
          emitMeta();
          return;
        }
        status = 'unavailable';
        emitMeta(errMsg);
        return;
      }
      if (cursor === 0 && !hasFetchedInfo) {
        status = 'unavailable';
      }
      emitMeta(errMsg);
      if (status === 'running') {
        schedule(ERROR_RETRY_INTERVAL_MS, runEpoch);
      }
    } finally {
      if (runEpoch === epoch) {
        inFlight = false;
      }
    }
  };

  // Start immediately on creation
  void poll(epoch);

  return {
    reload() {
      if (disposed || status === 'cancelled') return;
      clearTimer();
      epoch += 1;
      cursor = 0;
      size = 0;
      truncated = false;
      formatter.reset();
      fallbackWritten = false;
      hasFetchedInfo = false;
      status = 'running';
      inFlight = false;
      recheckAfterFlight = false;
      options.onReset();
      emitMeta();
      void poll(epoch);
    },
    async stop() {
      if (disposed) return false;
      if (status !== 'running') return true;
      if (stopPromise) return stopPromise;
      const run = (async () => {
        clearTimer();
        try {
          const raw = await options.request(buildShellInfoPath(options.id, options.directory), 'DELETE');
          if (disposed) return false;
          const envelopeStatus = responseEnvelopeStatus(raw);
          if (envelopeStatus === 404) {
            finalizeTerminal('cancelled');
            return true;
          }
          if (envelopeStatus !== null && (envelopeStatus < 200 || envelopeStatus >= 300)) {
            if (status === 'running' && !inFlight) schedule(LIVE_POLL_INTERVAL_MS, epoch);
            return false;
          }
          const parsedAfterStop = parseShellRecord(raw, options.directory);
          if (parsedAfterStop) {
            hasFetchedInfo = true;
            if (parsedAfterStop.command) command = parsedAfterStop.command;
            if (parsedAfterStop.cwd) cwd = parsedAfterStop.cwd;
            exitCode = parsedAfterStop.exitCode;
            pid = parsedAfterStop.pid;
            startedAt = parsedAfterStop.startedAt ?? startedAt;
            completedAt = parsedAfterStop.completedAt ?? completedAt;
            if (parsedAfterStop.status !== 'running') {
              status = parsedAfterStop.status;
              completedAt = completedAt ?? Date.now();
              epoch += 1;
              clearTimer();
              inFlight = false;
              emitMeta();
              return true;
            }
            epoch += 1;
            inFlight = false;
            void poll(epoch);
            return true;
          }
          // OpenCode `DELETE /api/shell/:id` removes the shell record and output file immediately (204 No Content).
          finalizeTerminal('cancelled');
          return true;
        } catch (err) {
          if (disposed) return false;
          if (isShellNotFoundError(err)) {
            finalizeTerminal('cancelled');
            return true;
          }
          if (status === 'running' && !inFlight) {
            schedule(LIVE_POLL_INTERVAL_MS, epoch);
          }
          return false;
        } finally {
          stopPromise = null;
        }
      })();
      stopPromise = run;
      return run;
    },
    markExternalExit(info) {
      if (disposed || status !== 'running') return;
      if (info?.status === 'cancelled') {
        finalizeTerminal('cancelled', info.exitCode);
        return;
      }
      if (info?.exitCode !== undefined && info.exitCode !== null) {
        exitCode = info.exitCode;
      }
      clearTimer();
      if (inFlight) {
        recheckAfterFlight = true;
      } else {
        void poll(epoch);
      }
    },
    dispose() {
      disposed = true;
      epoch += 1;
      clearTimer();
    },
  };
}
