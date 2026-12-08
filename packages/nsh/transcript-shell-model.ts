import { text, type Row } from './model';
import { isShellErrorLine, type ParsedShellOutput } from '../ui/src/components/chat/message/parts/shellOutputModel';

export type NativeShellActionData = {
  command: string;
  output: string;
  status: 'running' | 'pending' | 'completed' | 'error';
  exit: number | null;
  shellID?: string;
};

export type NativeShellPreviewSummary = {
  lines: { num: number; text: string; isError: boolean }[];
  totalLines: number;
  remainingLines: number;
  hasOutput: boolean;
};

const MAX_INLINE_PREVIEW_LINES = 8;

export function readNativeShellAction(source: Row | undefined): NativeShellActionData | null {
  if (!source || source.type !== 'text') return null;
  const raw = source.shellAction;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Row;
  const command = text(obj.command).trim() || text(source.text).trim();
  const output = typeof obj.output === 'string' ? obj.output : '';
  const rawStatus = text(obj.status).trim().toLowerCase();
  const rawExit = typeof obj.exit === 'number' && Number.isFinite(obj.exit) ? obj.exit : null;
  const status: NativeShellActionData['status'] =
    rawStatus === 'running'
      ? 'running'
      : rawStatus === 'pending'
        ? 'pending'
        : rawStatus === 'error' || rawStatus === 'failed'
          ? 'error'
          : rawStatus === 'completed'
            ? 'completed'
            : rawExit === 0
              ? 'completed'
              : 'error';
  const exit = rawExit !== null ? rawExit : status === 'completed' ? 0 : null;
  const shellID = text(obj.shellID).trim() || undefined;
  return { command, output, status, exit, ...(shellID ? { shellID } : {}) };
}

export function buildNativeShellPreview(
  parsed: ParsedShellOutput,
  maxLines = MAX_INLINE_PREVIEW_LINES,
): NativeShellPreviewSummary {
  const clean = parsed.cleanBody.replace(/\r?\n$/, '');
  if (!clean.trim()) {
    return { lines: [], totalLines: 0, remainingLines: 0, hasOutput: false };
  }
  const all = clean.split(/\r?\n/);
  const visible = all.slice(0, maxLines).map((line, idx) => ({
    num: idx + 1,
    text: line,
    isError: isShellErrorLine(line),
  }));
  return {
    lines: visible,
    totalLines: all.length,
    remainingLines: Math.max(0, all.length - visible.length),
    hasOutput: true,
  };
}
