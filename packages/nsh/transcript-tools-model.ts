import { list, record, text, type ChatTarget, type Row } from './model';
import { nativeAttachmentSource } from './attachment-presentation';
import { resourceKind, resourcePath } from './resources-model';
import { projectionToolOutput, projectionToolTime } from '../ui/src/sync/session-tool-content';
import { parseQuestionOutput } from '../ui/src/sync/recover-pending-questions';
import { isToolPartActive } from '../ui/src/components/chat/message/parts/toolRenderUtils';
import {
  isTaskToolName, normalizeTaskToolName, normalizeTaskSummaryEntries,
  prepareTaskOutputForDisplay, readTaskSessionIdFromOutput, readTaskSessionIdFromRecord,
  resolveTaskAgentName,
} from '../ui/src/components/chat/message/parts/taskToolModel';
import { formatShellCommandFirstLinePreview, readMetadataExitCode } from '../ui/src/components/chat/message/parts/shellOutputModel';

export type NativeToolFile = { path: string; patch: string; before?: string; after?: string; additions?: number; deletions?: number; status?: 'added' | 'deleted' | 'modified' | 'renamed' };
export type NativeToolField = { key: string; value: string };
export type NativeSearchFileMatch = { key: string; path: string; displayPath: string; line?: number; preview?: string };
export type NativeSearchFileGroup = {
  path: string;
  displayPath: string;
  fileName: string;
  dirPath: string;
  matches: NativeSearchFileMatch[];
};
export type NativeSearchOutput = {
  kind: 'content' | 'files';
  pattern: string;
  scopePath: string;
  rawPath: string;
  include: string;
  flags: string[];
  matches: NativeSearchFileMatch[];
  groups: NativeSearchFileGroup[];
  fileCount: number;
  matchCount: number;
  truncated: boolean;
  truncationNote: string;
  rawOutput: string;
};

const FILE_PATH_TOOL_NAMES = new Set(['edit', 'multiedit', 'apply_patch', 'write', 'create', 'file_write', 'read', 'view', 'file_read', 'cat', 'lsp', 'skill']);
const DIFF_FILE_TOOL_NAMES = new Set(['edit', 'multiedit', 'apply_patch', 'write', 'create', 'file_write']);
const READ_TOOL_NAMES = new Set(['read', 'view', 'file_read', 'cat']);
const WRITE_TOOL_NAMES = new Set(['write', 'create', 'file_write']);
const SEARCH_TOOL_NAMES = new Set(['grep', 'glob', 'search', 'find', 'ripgrep']);
const LIST_TOOL_NAMES = new Set(['list', 'ls', 'dir', 'list_files']);
const WEB_TOOL_NAMES = new Set(['webfetch', 'websearch', 'web-search', 'search_web', 'codesearch', 'perplexity', 'fetch', 'curl', 'wget']);

export function isFileSearchToolName(name: string): boolean {
  const lower = name.toLowerCase();
  return SEARCH_TOOL_NAMES.has(lower) || LIST_TOOL_NAMES.has(lower);
}

function positiveLine(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.trunc(value) : undefined;
}

function firstChangedLineFromDiff(diffText: string | undefined): number | undefined {
  if (!diffText) return undefined;
  let currentNewLine: number | undefined;
  for (const line of diffText.split('\n')) {
    const hunk = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(line);
    if (hunk) { currentNewLine = Number.parseInt(hunk[1]!, 10); continue; }
    if (currentNewLine === undefined) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) return currentNewLine;
    if (line.startsWith('-') && !line.startsWith('---')) return currentNewLine;
    if (!line.startsWith('\\') && !line.startsWith('diff ')) currentNewLine += 1;
  }
  return undefined;
}

function shortenPath(path: string, directory: string): string {
  const normalized = path.replace(/\\/g, '/'), root = directory.replace(/\\/g, '/').replace(/\/$/, '');
  return normalized === root ? '.' : root && normalized.startsWith(root + '/') ? normalized.slice(root.length + 1) : normalized;
}

/** Same seconds/minutes display as Web ToolPart; absent terminal time is not fabricated. */
export function nativeToolDuration(start: number | undefined, end: number | undefined, now?: number): string {
  if (start === undefined || !Number.isFinite(start)) return '';
  const finish = end ?? now;
  if (finish === undefined || !Number.isFinite(finish)) return '';
  const seconds = Math.max(0, finish - start) / 1000;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
  return `${(seconds < 0.05 && end !== undefined ? 0.1 : seconds).toFixed(1)}s`;
}

/** Typed leaves preserve unknown plugin inputs without replacing the tool UI with JSON. */
function fields(value: unknown, prefix = ''): NativeToolField[] {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return [{ key: prefix, value: String(value) }];
  if (Array.isArray(value)) return value.flatMap((item, index) => fields(item, `${prefix}[${index}]`));
  return Object.entries(record(value)).flatMap(([key, item]) => fields(item, prefix ? `${prefix}.${key}` : key));
}
function inputFrom(value: unknown): Row {
  if (typeof value !== 'string') return record(value);
  try { return record(JSON.parse(value)); } catch { return {}; }
}
function patchText(value: unknown) { return text(value) || text(record(value).patch); }
function fileStatus(value: unknown): NativeToolFile['status'] {
  return value === 'added' || value === 'deleted' || value === 'modified' || value === 'renamed' ? value : undefined;
}

export function nativeReadImagePath(path: string, directory: string): string | undefined {
  if (!path || /[\\/]$|^[a-z][a-z\d+.-]*:|^[\\/]{2}|[\u0000-\u001f\u007f]/i.test(path)) return;
  const kind = resourceKind(path.replace(/\\/g, '/'));
  if (kind !== 'image' && kind !== 'svg') return;
  if (!path.startsWith('/') && !directory.startsWith('/')) return;
  return resourcePath(path.startsWith('/') ? path : `${directory}/${path}`);
}

export function nativeReadImageResult(tool: Row, target: ChatTarget): string | undefined {
  const state = record(tool.state);
  for (const item of [...list(state.content), ...list(state.attachments)]) {
    if (item.type !== 'file' && item.type !== 'image') continue;
    const uri = text(item.uri) || text(item.url);
    if (uri && !/^data:image\//i.test(uri)) continue;
    const mime = text(item.mime) || text(item.mimeType);
    if (!uri && !/^image\//i.test(mime)) continue;
    const source = nativeAttachmentSource({ uri, mime, data: item.data }, target, '');
    if (source.kind === 'direct' && source.src.startsWith('data:image/')) return source.src;
  }
}

export function nativeToolDetails(tool: Row) {
  const state = record(tool.state), metadata = record(state.metadata ?? tool.metadata);
  const normalized = normalizeTaskToolName(tool.name || tool.tool);
  const name = (normalized === 'patch' ? 'apply_patch' : normalized) || 'tool';
  const input = inputFrom(state.input), output = projectionToolOutput(state) ?? '';
  const clock = tool.time === undefined ? record(state.time) : projectionToolTime(tool.time);
  const task = isTaskToolName(name);
  const sessionID = task ? readTaskSessionIdFromRecord(metadata) ?? readTaskSessionIdFromRecord(state) ?? readTaskSessionIdFromRecord(input) ?? readTaskSessionIdFromRecord(tool.metadata) ?? readTaskSessionIdFromOutput(output) : undefined;
  const fileDiff = record(metadata.filediff);
  const rawPath = text(fileDiff.file) || text(input.path) || text(input.filePath) || text(input.file_path) || text(metadata.filePath) || text(metadata.file_path) || text(metadata.path);
  const path = FILE_PATH_TOOL_NAMES.has(name) ? rawPath : '';
  const files: NativeToolFile[] = list(metadata.files).flatMap(file => {
    const path = text(file.movePath) || text(file.relativePath) || text(file.filePath) || text(file.file);
    const status = fileStatus(file.status);
    return path ? [{ path, patch: patchText(file.patch) || patchText(file.diff), ...(typeof file.before === 'string' ? { before: file.before } : {}), ...(typeof file.after === 'string' ? { after: file.after } : {}), ...(typeof file.additions === 'number' ? { additions: file.additions } : {}), ...(typeof file.deletions === 'number' ? { deletions: file.deletions } : {}), ...(status ? { status } : {}) }] : [];
  });
  if (path && !files.length && DIFF_FILE_TOOL_NAMES.has(name)) {
    const diff = patchText(fileDiff.patch) || patchText(fileDiff.diff) || patchText(metadata.patch) || patchText(metadata.diff);
    const status = fileStatus(fileDiff.status);
    files.push({ path, patch: diff,
      ...(status ? { status } : {}),
      ...(typeof fileDiff.before === 'string' ? { before: fileDiff.before } : name === 'edit' && typeof input.oldString === 'string' ? { before: input.oldString } : {}),
      ...(typeof fileDiff.after === 'string' ? { after: fileDiff.after } : name === 'edit' && typeof input.newString === 'string' ? { after: input.newString } : name === 'write' && typeof input.content === 'string' ? { after: input.content } : {}),
      ...(typeof fileDiff.additions === 'number' ? { additions: fileDiff.additions } : {}), ...(typeof fileDiff.deletions === 'number' ? { deletions: fileDiff.deletions } : {}),
    });
  }
  const line = READ_TOOL_NAMES.has(name) ? positiveLine(input.offset)
    : name === 'lsp' ? positiveLine(input.line)
    : WRITE_TOOL_NAMES.has(name) ? 1
    : DIFF_FILE_TOOL_NAMES.has(name) ? firstChangedLineFromDiff(files[0]?.patch)
    : undefined;
  const todos = ['todowrite', 'todoread'].includes(name) ? list(input.todos ?? metadata.todos) : [];
  const isShell = ['shell', 'bash', 'cmd', 'terminal'].includes(name);
  return {
    name, task, slim: tool.slim === true, status: text(state.status), title: text(state.title), description: text(input.description) || text(metadata.description) || text(state.title), input, path, line,
    active: isToolPartActive({ state: { status: state.status, time: clock } }),
    // Preserve raw incomplete streamed input rather than pretending it is parsed.
    streamingInput: typeof state.input === 'string' && !Object.keys(input).length ? state.input : '',
    command: isShell ? text(input.command) : '',
    exitCode: isShell ? (readMetadataExitCode(metadata) ?? readMetadataExitCode(record(tool.metadata))) : null,
    fields: fields(input), files, todos, sessionID,
    agent: task ? resolveTaskAgentName(input, metadata, tool.metadata) : undefined,
    summary: task ? normalizeTaskSummaryEntries(metadata.summary ?? metadata.entries ?? metadata.tools ?? metadata.calls) : [],
    output: task ? prepareTaskOutputForDisplay(output) : output,
    error: text(state.error) || text(record(state.error).message),
    start: typeof clock.start === 'number' && Number.isFinite(clock.start) ? clock.start : undefined,
    end: typeof clock.end === 'number' && Number.isFinite(clock.end) ? clock.end : undefined,
  };
}

/** Display-only shortening never changes the source path passed to navigation. */
export function nativeToolDescription(details: ReturnType<typeof nativeToolDetails>, directory: string): string {
  // Web ToolPart summary for the question tool; the wording is not localized there either.
  if (details.name === 'question' && Array.isArray(details.input.questions)) {
    const count = details.input.questions.length;
    return `Asked ${count} question${count !== 1 ? 's' : ''}`;
  }
  if (details.name === 'lsp') {
    const operation = text(details.input.operation) || 'lsp';
    if (operation === 'workspaceSymbol') {
      const q = text(details.input.query).trim();
      return q ? `${operation} "${q}"` : operation;
    }
    const displayPath = details.path ? shortenPath(details.path, directory) : '';
    if (operation === 'documentSymbol') return displayPath ? `${operation} ${displayPath}` : operation;
    const line = positiveLine(details.input.line);
    const character = typeof details.input.character === 'number' && Number.isFinite(details.input.character) ? Math.trunc(details.input.character) : undefined;
    const position = line !== undefined && character !== undefined ? `:${line}:${character}` : '';
    return displayPath ? `${operation} ${displayPath}${position}` : operation;
  }
  const path = details.path || (details.files.length === 1 ? details.files[0].path : '');
  if (path) return shortenPath(path, directory);
  if (details.command) return formatShellCommandFirstLinePreview(details.command, 100);
  if (details.task) return details.description.slice(0, 80);
  if (SEARCH_TOOL_NAMES.has(details.name)) return details.description || text(details.input.pattern) || text(details.input.query);
  if (LIST_TOOL_NAMES.has(details.name)) {
    const dir = text(details.input.path);
    return details.description || (dir ? shortenPath(dir, directory) : '');
  }
  if (WEB_TOOL_NAMES.has(details.name)) {
    return details.description || text(details.input.url) || text(details.input.URL) || text(details.input.query);
  }
  return details.description;
}

const MATCH_SUMMARY_LINE = /^(?:Found \d+ match(?:es)?|No files found|No matches found|\(Results are truncated.*|\.\.\.|\[\d+ more .*\])$/i;
const TRUNCATION_LINE = /^(?:\(Results are truncated.*|\.\.\.|\[\d+ more .*\])$/i;

function looksLikeFilePath(candidate: string): boolean {
  const value = candidate.trim();
  if (!value || value.length > 512) return false;
  if (/[\u0000-\u001f\u007f*?`"<>|]/.test(value)) return false;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) return false;
  if (value.endsWith('/') || value.endsWith('\\')) return false;
  if (value.includes('/') || value.includes('\\')) return !/\s{2,}/.test(value);
  return /^[A-Za-z0-9._-]+\.[A-Za-z0-9_-]{1,16}$/.test(value);
}

function looksLikeListLeafName(candidate: string): boolean {
  const value = candidate.trim();
  if (!value || value.length > 256) return false;
  if (/[\u0000-\u001f\u007f*?`"<>|]/.test(value)) return false;
  if (value.includes('  ')) return false;
  if (value.endsWith('/') || value.endsWith('\\')) return false;
  return /^[A-Za-z0-9._@+-][A-Za-z0-9._@+\- ]*$/.test(value) && !/\s{2,}/.test(value) && value.split(/\s+/).length <= 3;
}

function resolveSearchPath(raw: string, directory: string, inputPath: string): string {
  const normalized = raw.replace(/\\/g, '/').trim();
  if (normalized.startsWith('/')) return resourcePath(normalized);
  const base = inputPath.startsWith('/') ? inputPath : directory;
  if (!base) return normalized;
  return resourcePath(`${base.replace(/\/+$/, '')}/${normalized}`);
}

function splitDisplayPath(displayPath: string): { fileName: string; dirPath: string } {
  const normalized = displayPath.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  if (slash === -1) return { fileName: normalized, dirPath: '' };
  return { fileName: normalized.slice(slash + 1) || normalized, dirPath: normalized.slice(0, slash) };
}

function parseListTreeMatches(lines: readonly string[], directory: string, inputPath: string): NativeSearchFileMatch[] {
  const baseRoot = inputPath
    ? resolveSearchPath(inputPath, directory, '')
    : directory ? resourcePath(directory) : '';
  const stack: Array<{ indent: number; dir: string }> = [];
  const matches: NativeSearchFileMatch[] = [];
  let unrecognized = 0;
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!;
    const trimmed = raw.trim();
    if (!trimmed || MATCH_SUMMARY_LINE.test(trimmed)) continue;
    const indent = raw.length - raw.trimStart().length;
    if (trimmed.endsWith('/') || trimmed.endsWith('\\')) {
      const dirSegment = trimmed.replace(/[\\/]+$/, '');
      if (!dirSegment || /[\u0000-\u001f\u007f*?`"<>|]/.test(dirSegment)) {
        unrecognized += 1;
        if (unrecognized > 2) return [];
        continue;
      }
      while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop();
      const parent = stack.length > 0 ? stack[stack.length - 1]!.dir : baseRoot;
      const nextDir = dirSegment.startsWith('/')
        ? resourcePath(dirSegment)
        : parent ? resourcePath(`${parent.replace(/\/+$/, '')}/${dirSegment}`) : dirSegment;
      stack.push({ indent, dir: nextDir });
      continue;
    }
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop();
    const parent = stack.length > 0 ? stack[stack.length - 1]!.dir : baseRoot;
    if (looksLikeFilePath(trimmed) || (stack.length > 0 && looksLikeListLeafName(trimmed))) {
      const resolved = trimmed.startsWith('/')
        ? resourcePath(trimmed)
        : parent ? resourcePath(`${parent.replace(/\/+$/, '')}/${trimmed}`) : resolveSearchPath(trimmed, directory, inputPath);
      matches.push({ key: `${resolved}:${index}`, path: resolved, displayPath: shortenPath(resolved, directory) });
      continue;
    }
    unrecognized += 1;
    if (unrecognized > 2) return [];
  }
  return matches;
}

/** Parses structured file/line entries from grep/glob/list outputs so users can jump straight to file preview. */
export function nativeSearchFileMatches(details: ReturnType<typeof nativeToolDetails>, directory: string): NativeSearchFileMatch[] {
  if (!isFileSearchToolName(details.name) || details.slim || !details.output.trim()) return [];
  const inputPath = text(details.input.path).trim();
  const lines = details.output.split(/\r?\n/);
  if (LIST_TOOL_NAMES.has(details.name)) {
    return parseListTreeMatches(lines, directory, inputPath);
  }
  const matches: NativeSearchFileMatch[] = [];
  let currentFile = '';
  let unrecognized = 0;
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!;
    const trimmed = raw.trim();
    if (!trimmed || MATCH_SUMMARY_LINE.test(trimmed)) continue;
    // OpenCode grouped grep format:
    // /path/to/file.ts:
    //   Line 42: matched content
    if (currentFile) {
      const groupedLine = /^\s*Line\s+(\d+):\s*(.*)$/i.exec(raw);
      if (groupedLine) {
        const line = positiveLine(Number.parseInt(groupedLine[1]!, 10));
        matches.push({ key: `${currentFile}:${line ?? index}:${index}`, path: currentFile, displayPath: shortenPath(currentFile, directory), line, preview: groupedLine[2]!.trim() || undefined });
        continue;
      }
    }
    if (!raw.startsWith(' ') && !raw.startsWith('\t') && trimmed.endsWith(':') && looksLikeFilePath(trimmed.slice(0, -1))) {
      currentFile = resolveSearchPath(trimmed.slice(0, -1), directory, inputPath);
      continue;
    }
    currentFile = '';
    // Standard ripgrep / grep format: path:line(:col)?:preview
    const rg = /^([^:\s][^:]*?):(\d+)(?::\d+)?:\s*(.*)$/.exec(trimmed);
    if (rg && looksLikeFilePath(rg[1]!)) {
      const resolved = resolveSearchPath(rg[1]!, directory, inputPath);
      const line = positiveLine(Number.parseInt(rg[2]!, 10));
      matches.push({ key: `${resolved}:${line ?? index}:${index}`, path: resolved, displayPath: shortenPath(resolved, directory), line, preview: rg[3]!.trim() || undefined });
      continue;
    }
    // Glob / file-list format: one path per line
    if (looksLikeFilePath(trimmed)) {
      const resolved = resolveSearchPath(trimmed, directory, inputPath);
      matches.push({ key: `${resolved}:${index}`, path: resolved, displayPath: shortenPath(resolved, directory) });
      continue;
    }
    unrecognized += 1;
    if (unrecognized > 2) return [];
  }
  return matches;
}

/** Structured projection for the search/find/list NativeSheet inspector. */
export function nativeSearchOutput(details: ReturnType<typeof nativeToolDetails>, directory: string): NativeSearchOutput {
  const matches = nativeSearchFileMatches(details, directory);
  const byFile = new Map<string, NativeSearchFileGroup>();
  for (const match of matches) {
    const existing = byFile.get(match.path);
    if (existing) {
      existing.matches.push(match);
      continue;
    }
    const { fileName, dirPath } = splitDisplayPath(match.displayPath);
    byFile.set(match.path, {
      path: match.path,
      displayPath: match.displayPath,
      fileName,
      dirPath,
      matches: [match],
    });
  }
  const groups = [...byFile.values()];
  const hasLineMatches = matches.some(item => item.line !== undefined || item.preview !== undefined);
  const rawPath = text(details.input.path).trim();
  const scopePath = rawPath ? shortenPath(rawPath, directory) : '';
  const pattern = text(details.input.pattern).trim() || text(details.input.query).trim();
  const include = text(details.input.include).trim();
  const flags: string[] = [];
  if (details.input.literal === true) flags.push('literal');
  if (details.input.caseSensitive === false) flags.push('ignore-case');
  if (details.input.hidden === true) flags.push('hidden');
  let truncationNote = '';
  for (const line of details.output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed && TRUNCATION_LINE.test(trimmed)) {
      truncationNote = trimmed;
      break;
    }
  }
  return {
    kind: hasLineMatches ? 'content' : 'files',
    pattern,
    scopePath,
    rawPath,
    include,
    flags,
    matches,
    groups,
    fileCount: groups.length,
    matchCount: matches.length,
    truncated: !!truncationNote,
    truncationNote,
    rawOutput: details.output,
  };
}

export function isWebMarkdownToolName(name: string): boolean {
  return WEB_TOOL_NAMES.has(name);
}

export type NativeQuestionBody =
  | { kind: 'answers'; items: { question: string; answer: string }[] }
  | { kind: 'questions'; items: { header: string; question: string; options: string[] }[] }
  | { kind: 'awaiting' };

/** Web ToolPart question-tool body: parsed Q&A, else the asked questions from input, else awaiting. Failed calls have no question body. */
export function nativeQuestionBody(details: ReturnType<typeof nativeToolDetails>): NativeQuestionBody | null {
  if (details.name !== 'question') return null;
  if (details.status === 'completed' && details.output) {
    const parsed = parseQuestionOutput(details.output);
    if (parsed?.length) return { kind: 'answers', items: parsed };
  }
  if (details.status === 'error') return null;
  const items = list(details.input.questions).map(item => ({
    header: text(item.header), question: text(item.question),
    options: list(item.options).map(option => text(option.label)).filter(Boolean),
  }));
  return items.length ? { kind: 'questions', items } : { kind: 'awaiting' };
}

export type NativeMultiFileEntry = { path: string; name: string; added: number | null; removed: number | null };

function displayCount(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : null;
}
function combineCount(base: number | null, incoming: number | null): number | null {
  if (base === null) return incoming;
  if (incoming === null) return base;
  return base + incoming;
}

/** Same per-file basename row as Web `getMultiFileDescription`. Empty means the single-line description and total stay. */
export function nativeMultiFileEntries(details: ReturnType<typeof nativeToolDetails>): NativeMultiFileEntry[] {
  if (details.name !== 'apply_patch' || details.files.length <= 1) return [];
  const entries = new Map<string, NativeMultiFileEntry>();
  for (const file of details.files) {
    if (!file.path) continue;
    const added = displayCount(file.additions), removed = displayCount(file.deletions);
    const existing = entries.get(file.path);
    if (existing) {
      existing.added = combineCount(existing.added, added);
      existing.removed = combineCount(existing.removed, removed);
      continue;
    }
    const name = file.path.replace(/\\/g, '/').split('/').pop();
    entries.set(file.path, { path: file.path, name: name || file.path, added, removed });
  }
  return [...entries.values()];
}
