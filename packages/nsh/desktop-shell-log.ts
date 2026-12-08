import { record, text, unwrap, type Message } from './model';
import { nativeMessageEntry } from './transcript-body-model';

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

export function parseShellRecord(raw: unknown, fallbackDirectory: string): DesktopShellSummary | null {
  const row = record(unwrap(raw));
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
  const page = record(unwrap(raw));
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

export async function fetchWorkspaceShells(
  request: ShellLogRequestFn,
  directory: string,
): Promise<DesktopShellSummary[]> {
  const q = directory ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : '';
  const raw = unwrap(await request(`/api/shell${q}`));
  const items = Array.isArray(raw) ? raw : [];
  const out: DesktopShellSummary[] = [];
  for (const item of items) {
    const parsed = parseShellRecord(item, directory);
    if (parsed) out.push(parsed);
  }
  return out;
}

/**
 * Extracts background/tracked shells referenced by tool parts in the current session's messages,
 * preserving finished shells so users can inspect historical output even after `shell.exited`
 * removes them from live running inventory.
 */
export function extractSessionBackgroundShells(
  messages: readonly Message[],
  fallbackDirectory: string,
): DesktopShellSummary[] {
  const byId = new Map<string, DesktopShellSummary>();
  for (const msg of messages) {
    const parts = Array.isArray(msg.files) ? nativeMessageEntry(msg).parts : (msg.tools ?? []);
    for (const part of parts) {
      if (part.type !== 'tool') continue;
      const toolName = text(part.tool).toLowerCase();
      if (toolName !== 'shell' && toolName !== 'bash' && toolName !== 'run_command') continue;
      const state = record(part.state);
      const meta = record(state.metadata);
      const input = record(state.input);
      const shellID = text(meta.shellID) || text(meta.shell_id);
      if (!shellID) continue;
      const rawOutput = text(state.output);
      const isBackground =
        meta.background === true ||
        meta.movedToBackground === true ||
        /moved to the background/i.test(rawOutput);
      const statusRaw = text(state.status).toLowerCase();
      const exitCode = numOrNull(meta.exitCode) ?? numOrNull(meta.exit_code) ?? numOrNull(meta.exit);
      const time = record(state.time);
      const command = text(input.command) || text(meta.command) || text(state.title);
      const cwd = text(input.cwd) || text(meta.cwd) || fallbackDirectory;
      if (!isBackground && statusRaw !== 'running' && !shellID.startsWith('sh_')) continue;
      const prev = byId.get(shellID);
      const status: ShellLogStatus =
        isBackground && statusRaw === 'completed'
          ? (prev?.status ?? 'exited')
          : normalizeShellStatus(statusRaw, exitCode);
      byId.set(shellID, {
        id: shellID,
        directory: fallbackDirectory,
        command: command || prev?.command || '',
        cwd: cwd || prev?.cwd || fallbackDirectory,
        status,
        exitCode: exitCode ?? prev?.exitCode ?? null,
        pid: numOrNull(meta.pid) ?? prev?.pid ?? null,
        startedAt: numOrNull(time.start) ?? prev?.startedAt ?? null,
        completedAt: numOrNull(time.end) ?? prev?.completedAt ?? null,
        sessionID: text(record(msg.projectionInfo).sessionID),
        fallbackOutput: rawOutput && !/moved to the background/i.test(rawOutput) ? rawOutput : prev?.fallbackOutput,
      });
    }
  }
  return [...byId.values()].reverse();
}

export type ShellLogStreamController = Readonly<{
  reload: () => void;
  stop: () => Promise<boolean>;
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
  let endsWithCR = false;
  let status: ShellLogStatus = 'running';
  let command = options.initialCommand ?? '';
  let cwd = options.directory;
  let exitCode: number | null = null;
  let pid: number | null = null;
  let startedAt: number | null = null;
  let completedAt: number | null = null;
  let fallbackWritten = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const emitMeta = (error?: string) => {
    options.onMeta({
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
      ...(error ? { error } : {}),
    });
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
    try {
      // 1. Read shell status BEFORE draining output so we capture all bytes written prior to exit.
      const rawInfo = await options.request(buildShellInfoPath(options.id, options.directory));
      if (disposed || runEpoch !== epoch) return;
      const parsedInfo = parseShellRecord(rawInfo, options.directory);
      if (parsedInfo) {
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
        const page = parseShellOutputPage(rawPage);
        if (!page) throw new Error('Shell output unavailable');

        if (page.output.length > 0) {
          const formatted = shellLogNewlines(page.output, endsWithCR);
          endsWithCR = page.output.endsWith('\r');
          options.onChunk(formatted);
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
        schedule(LIVE_POLL_INTERVAL_MS, runEpoch);
      }
    } catch (err) {
      if (disposed || runEpoch !== epoch) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      // If the shell file was pruned (404) and we have fallback output from the chat transcript, show it cleanly.
      if (cursor === 0 && !fallbackWritten && options.fallbackOutput) {
        fallbackWritten = true;
        status = 'exited';
        const formatted = shellLogNewlines(options.fallbackOutput, false);
        size = options.fallbackOutput.length;
        cursor = size;
        options.onChunk(formatted);
        emitMeta();
        return;
      }
      if (cursor === 0) {
        status = 'unavailable';
      }
      emitMeta(errMsg);
      if (status === 'running') {
        schedule(ERROR_RETRY_INTERVAL_MS, runEpoch);
      }
    } finally {
      inFlight = false;
    }
  };

  // Start immediately on creation
  void poll(epoch);

  return {
    reload() {
      if (disposed) return;
      clearTimer();
      epoch += 1;
      cursor = 0;
      size = 0;
      truncated = false;
      endsWithCR = false;
      fallbackWritten = false;
      status = 'running';
      inFlight = false;
      options.onReset();
      emitMeta();
      void poll(epoch);
    },
    async stop() {
      if (disposed) return false;
      try {
        await options.request(buildShellInfoPath(options.id, options.directory), 'DELETE');
        if (!disposed) {
          // Trigger immediate final drain to capture exit output + status
          clearTimer();
          inFlight = false;
          void poll(epoch);
        }
        return true;
      } catch {
        return false;
      }
    },
    dispose() {
      disposed = true;
      epoch += 1;
      clearTimer();
    },
  };
}
