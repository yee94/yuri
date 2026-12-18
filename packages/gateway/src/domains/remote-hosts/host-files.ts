import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { editFileTool, readUtf8Text, truncateHead } from '../assistants/coding-tools.ts';
import { fail, isRecord } from '../workspace/http.ts';
import { hostCwd, runHostProcess } from './host-exec.ts';

export const fileTools = ['read', 'write', 'edit', 'grep'] as const;
export type FileTool = typeof fileTools[number];
const fileFields = {
  read: ['offset', 'limit'], write: ['content'], edit: ['edits'], grep: ['pattern', 'include', 'literal', 'ignoreCase'],
};
export interface HostFileInput {
  host: string;
  path: string;
  cwd?: string;
  offset?: number;
  limit?: number;
  content?: string;
  edits?: { oldText: string; newText: string }[];
  pattern?: string;
  include?: string;
  literal?: boolean;
  ignoreCase?: boolean;
}

const token = (v: unknown, max = 4096) => typeof v === 'string' && !!v.trim() && v.length <= max && !v.includes('\0');
export function validHostFile(tool: FileTool, value: unknown): value is HostFileInput {
  if (!isRecord(value) || !fileTools.includes(tool) || !token(value.host, 256) || !token(value.path)) return false;
  if (value.cwd !== undefined && !token(value.cwd)) return false;
  const allowed = ['host', 'path', 'cwd', ...fileFields[tool]];
  if (Object.keys(value).some(k => !allowed.includes(k)) || Buffer.byteLength(JSON.stringify(value)) > 64 * 1024) return false;
  switch (tool) {
    case 'read': return [value.offset, value.limit].every(n => n === undefined || (typeof n === 'number' && Number.isSafeInteger(n) && n > 0));
    case 'write': return typeof value.content === 'string';
    case 'edit': return Array.isArray(value.edits) && value.edits.length > 0 && value.edits.length <= 100 && value.edits.every(e =>
      isRecord(e) && Object.keys(e).length === 2 && typeof e.oldText === 'string' && e.oldText.length > 0 && typeof e.newText === 'string');
    case 'grep': return token(value.pattern) && (value.include === undefined || token(value.include)) &&
      [value.literal, value.ignoreCase].every(b => b === undefined || typeof b === 'boolean');
  }
}

const pending = new Map<string, Promise<unknown>>();
async function mutate<T>(target: string, work: () => Promise<T>) {
  const key = await realpath(target).catch(() => target);
  const next = (pending.get(key) ?? Promise.resolve()).then(work, work);
  pending.set(key, next);
  try { return await next; } finally { if (pending.get(key) === next) pending.delete(key); }
}

export async function runHostFile(tool: FileTool, input: unknown, signal?: AbortSignal) {
  if (!validHostFile(tool, input)) throw fail(400, 'validation_error', 'Invalid host file arguments.');
  signal?.throwIfAborted();
  const cwd = hostCwd(input.cwd);
  const target = path.resolve(cwd, input.path);
  if (tool === 'grep') {
    const windows = process.platform === 'win32';
    const args = windows ? ['-nH', '--color=never', ...(input.include ? ['-g', input.include] : [])]
      : ['-rIHn', '--exclude-dir=.git', '--exclude-dir=node_modules', ...(input.include ? [`--include=${input.include}`] : [])];
    if (input.literal) args.push('-F');
    else if (!windows) args.push('-E');
    if (input.ignoreCase) args.push('-i');
    args.push('-e', input.pattern!, '--', input.path === '-' ? target : input.path);
    const result = await runHostProcess({ file: windows ? 'rg' : 'grep', args }, { cwd, timeoutMs: 20_000, maxOutputBytes: 50 * 1024 }, signal);
    signal?.throwIfAborted();
    if (result.timedOut || (!result.ok && result.exitCode !== 1)) throw fail(422, 'grep_failed', result.stderr || 'Search failed or timed out.');
    return { text: result.stdout, truncated: result.truncated };
  }
  try {
    if (tool === 'write') return await mutate(target, async () => {
      const existing = await stat(target).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (existing && !existing.isFile()) throw new Error('Expected a regular file.');
      signal?.throwIfAborted();
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, input.content!, { signal });
      return { bytes: Buffer.byteLength(input.content!) };
    });
    const info = await stat(target);
    if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new Error('Expected a regular file up to 8 MiB.');
    if (tool === 'edit') return await mutate(target, async () => {
      await editFileTool(target, input.path, input.edits!, signal, true);
      return { replacements: input.edits!.length };
    });
    const text = await readUtf8Text(target, signal);
    const offset = input.offset ?? 1;
    let start = 0;
    for (let line = 1; line < offset; line++) {
      start = text.indexOf('\n', start) + 1;
      if (!start) throw new Error('Offset is beyond the end of the file.');
    }
    const limit = Math.min(input.limit ?? 2000, 2000);
    let end = start;
    for (let line = 0; line < limit && end < text.length; line++) {
      const newline = text.indexOf('\n', end);
      end = newline < 0 ? text.length : newline + 1;
    }
    const page = truncateHead(text.slice(start, end));
    if (page.firstLineExceedsLimit) throw new Error('Line exceeds 50 KiB. Use host_exec to read a byte range.');
    const truncated = end < text.length || page.truncated;
    return { text: page.content, truncated, ...(truncated ? { nextOffset: offset + page.outputLines } : {}) };
  } catch (error) {
    signal?.throwIfAborted();
    throw fail(422, 'host_file_failed', error instanceof Error ? error.message : 'File operation failed.');
  }
}
