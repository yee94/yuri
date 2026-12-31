import { list, record, text, type ChatTarget, type Row } from './model';
import { nativeAttachmentSource } from './attachment-presentation';
import { resolveResourcePath, resourceAbsolute, resourceKind, resourcePath } from './resources-model';
import { projectionToolOutput, projectionToolTime } from '../ui/src/sync/session-tool-content';
import { fleetToolTarget } from '../ui/src/lib/fleetTool';
import { parseQuestionOutput } from '../ui/src/sync/recover-pending-questions';
import { isToolPartActive } from '../ui/src/components/chat/message/parts/toolRenderUtils';
import { isTaskToolName, normalizeTaskToolName, normalizeTaskSummaryEntries, prepareTaskOutputForDisplay, readTaskSessionIdFromOutput, readTaskSessionIdFromRecord, resolveTaskAgentName } from '../ui/src/components/chat/message/parts/taskToolModel';
import { formatShellCommandFirstLinePreview, readMetadataExitCode } from '../ui/src/components/chat/message/parts/shellOutputModel';
import { countWriteContentLines, getToolPartLineDiffTotals } from '../ui/src/components/chat/message/parts/toolDiffUtils';

export type NativeToolFile = { path: string; patch: string; before?: string; after?: string; additions?: number; deletions?: number; status?: 'added' | 'deleted' | 'modified' | 'renamed'; writeFallback?: boolean };
export type NativeToolField = { key: string; value: string };
export type NativeSearchFileMatch = { key: string; path: string; displayPath: string; line?: number; preview?: string };
export type NativeSearchFileGroup = { path: string; displayPath: string; fileName: string; dirPath: string; matches: NativeSearchFileMatch[] };
export type NativeSearchOutput = { kind: 'content' | 'files'; pattern: string; scopePath: string; rawPath: string; include: string; flags: string[]; matches: NativeSearchFileMatch[]; groups: NativeSearchFileGroup[]; fileCount: number; matchCount: number; truncated: boolean; truncationNote: string; rawOutput: string };
export type NativeQuestionBody = { kind: 'answers'; items: { question: string; answer: string }[] } | { kind: 'questions'; items: { header: string; question: string; options: string[] }[] } | { kind: 'awaiting' };
export type NativeMultiFileEntry = { path: string; name: string; added: number | null; removed: number | null };

const set = (s: string) => new Set(s.split(' '));
export const DIFF_FILE_TOOLS = set('edit multiedit apply_patch write create file_write'), SHELL_TOOLS = set('shell bash cmd terminal'), CODE_EXEC_TOOLS = set('execute');
export const READ_TOOLS = set('read view file_read cat'), DIRECT_FILE_TOOLS = set('read view file_read cat lsp'), TODO_TOOLS = set('todowrite todoread');
const FILE_PATH_TOOLS = set('edit multiedit apply_patch write create file_write read view file_read cat lsp skill'), WRITE_TOOLS = set('write create file_write');
const SEARCH_TOOLS = set('grep glob search find ripgrep'), LIST_TOOLS = set('list ls dir list_files'), WEB_TOOLS = set('webfetch websearch web-search search_web codesearch perplexity fetch curl wget');
const INVALID_PATH_CHARS = /[\u0000-\u001f\u007f*?`"<>|]/, MATCH_SUMMARY_LINE = /^(?:Found \d+ match(?:es)?|No files found|No matches found|\(Results are truncated.*|\.\.\.|\[\d+ more .*\])$/i, TRUNCATION_LINE = /^(?:\(Results are truncated.*|\.\.\.|\[\d+ more .*\])$/i;

export const isFileSearchToolName = (name: string) => { const l = name.toLowerCase(); return SEARCH_TOOLS.has(l) || LIST_TOOLS.has(l); }, isWebMarkdownToolName = (name: string) => WEB_TOOLS.has(name);
export const isPathToolName = (name: string) => { const n = normalizeTaskToolName(name), norm = n === 'patch' ? 'apply_patch' : n; return norm !== 'skill' && (FILE_PATH_TOOLS.has(norm) || LIST_TOOLS.has(norm)); };
const finiteNum = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : undefined, positiveLine = (v: unknown): number | undefined => { const n = finiteNum(v); return n !== undefined && n >= 1 ? Math.trunc(n) : undefined; };
const normSlash = (p: string) => p.replace(/\\/g, '/'), shortenPath = (path: string, directory: string) => { const n = normSlash(path), r = normSlash(directory).replace(/\/$/, ''); return n === r ? '.' : r && n.startsWith(r + '/') ? n.slice(r.length + 1) : n; };
function firstChangedLineFromDiff(diffText: string | undefined): number | undefined {
  if (!diffText) return undefined;
  let current: number | undefined;
  for (const line of diffText.split('\n')) {
    const hunk = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(line);
    if (hunk) { current = Number.parseInt(hunk[1]!, 10); continue; }
    if (current === undefined) continue;
    if ((line.startsWith('+') && !line.startsWith('+++')) || (line.startsWith('-') && !line.startsWith('---'))) return current;
    if (!line.startsWith('\\') && !line.startsWith('diff ')) current++;
  }
}
/** Same seconds/minutes display as Web ToolPart; absent terminal time is not fabricated. */
export const nativeToolDuration = (start: number | undefined, end: number | undefined, now?: number): string => {
  const s = finiteNum(start), finish = finiteNum(end ?? now); if (s === undefined || finish === undefined) return '';
  const sec = Math.max(0, finish - s) / 1000;
  return sec >= 60 ? `${Math.floor(sec / 60)}m ${Math.floor(sec % 60)}s` : `${(sec < 0.05 && end !== undefined ? 0.1 : sec).toFixed(1)}s`;
};
/** Typed leaves preserve unknown plugin inputs without replacing the tool UI with JSON. */
const fields = (v: unknown, p = ''): NativeToolField[] => v === null || ['string', 'number', 'boolean'].includes(typeof v) ? [{ key: p, value: String(v) }] : Array.isArray(v) ? v.flatMap((x, i) => fields(x, `${p}[${i}]`)) : Object.entries(record(v)).flatMap(([k, x]) => fields(x, p ? `${p}.${k}` : k));
const inputFrom = (v: unknown): Row => { if (typeof v !== 'string') return record(v); try { return record(JSON.parse(v)); } catch { return {}; } };
const patchText = (v: unknown) => text(v) || text(record(v).patch), fileStatus = (v: unknown): NativeToolFile['status'] => v === 'added' || v === 'deleted' || v === 'modified' || v === 'renamed' ? v : undefined;
const CREATED_FILE_OUTPUT_PATTERN = /^Created file successfully(?::|\b)/i;
const toToolFile = (path: string, patch: string, src: Row, before?: string, after?: string, fallbackStatus?: NativeToolFile['status'], fallbackAdditions?: number, fallbackDeletions?: number, writeFallback?: boolean): NativeToolFile => {
  const status = fileStatus(src.status) ?? fallbackStatus, b = before ?? (typeof src.before === 'string' ? src.before : undefined), a = after ?? (typeof src.after === 'string' ? src.after : undefined);
  const additions = typeof src.additions === 'number' ? src.additions : fallbackAdditions, deletions = typeof src.deletions === 'number' ? src.deletions : fallbackDeletions;
  return { path, patch, ...(status ? { status } : {}), ...(b !== undefined ? { before: b } : {}), ...(a !== undefined ? { after: a } : {}), ...(additions !== undefined ? { additions } : {}), ...(deletions !== undefined ? { deletions } : {}), ...(writeFallback ? { writeFallback: true } : {}) };
};
export function nativeReadImagePath(path: string, directory: string): string | undefined {
  if (!path || /[\\/]$|^[\\/]{2}|[\u0000-\u001f\u007f]/.test(path)) return;
  const absolute = resourceAbsolute(path);
  if (!absolute && (/^[a-z][a-z\d+.-]*:/i.test(path) || !resourceAbsolute(directory))) return;
  const kind = resourceKind(normSlash(path));
  return kind === 'image' || kind === 'svg' ? resourcePath(resolveResourcePath(path, directory)) : undefined;
}
export function nativeReadImageResult(tool: Row, target: ChatTarget): string | undefined {
  const state = record(tool.state);
  for (const item of [...list(state.content), ...list(state.attachments)]) {
    if (item.type !== 'file' && item.type !== 'image') continue;
    const uri = text(item.uri) || text(item.url), mime = text(item.mime) || text(item.mimeType);
    if ((uri && !/^data:image\//i.test(uri)) || (!uri && !/^image\//i.test(mime))) continue;
    const src = nativeAttachmentSource({ uri, mime, data: item.data }, target, '');
    if (src.kind === 'direct' && src.src.startsWith('data:image/')) return src.src;
  }
}
export function nativeToolDetails(tool: Row) {
  const state = record(tool.state), metadata = record(state.metadata ?? tool.metadata), norm = normalizeTaskToolName(tool.name || tool.tool), name = (norm === 'patch' ? 'apply_patch' : norm) || 'tool';
  const input = inputFrom(state.input), output = projectionToolOutput(state) ?? '', clock = tool.time === undefined ? record(state.time) : projectionToolTime(tool.time), task = isTaskToolName(name);
  const sessionID = task ? readTaskSessionIdFromRecord(metadata) ?? readTaskSessionIdFromRecord(state) ?? readTaskSessionIdFromRecord(input) ?? readTaskSessionIdFromRecord(tool.metadata) ?? readTaskSessionIdFromOutput(output) : undefined;
  const fileDiff = record(metadata.filediff), path = FILE_PATH_TOOLS.has(name) ? (text(fileDiff.file) || text(input.path) || text(input.filePath) || text(input.file_path) || text(metadata.filePath) || text(metadata.file_path) || text(metadata.filepath) || text(metadata.path)) : '';
  const files: NativeToolFile[] = list(metadata.files).flatMap(f => { const p = text(f.movePath) || text(f.relativePath) || text(f.filePath) || text(f.file); return p ? [toToolFile(p, patchText(f.patch) || patchText(f.diff), f)] : []; });
  if (path && !files.length && DIFF_FILE_TOOLS.has(name)) {
    const isWrite = WRITE_TOOLS.has(name), writeContent = isWrite && typeof input.content === 'string' ? input.content : undefined;
    const writeCompleted = isWrite && text(state.status) === 'completed';
    const writeCreated = writeCompleted && (metadata.exists === false || name === 'create' || CREATED_FILE_OUTPUT_PATTERN.test(output.trim()));
    const patch = patchText(fileDiff.patch) || patchText(fileDiff.diff) || patchText(metadata.patch) || patchText(metadata.diff);
    const before = typeof fileDiff.before === 'string' ? fileDiff.before : name === 'edit' && typeof input.oldString === 'string' ? input.oldString : writeCreated && writeContent !== undefined ? '' : undefined;
    const after = typeof fileDiff.after === 'string' ? fileDiff.after : name === 'edit' && typeof input.newString === 'string' ? input.newString : writeContent;
    const writeFallback = writeCompleted && !writeCreated && before === undefined && writeContent !== undefined && !patch;
    const writeAdditions = writeCompleted && writeContent !== undefined ? countWriteContentLines(input) : undefined;
    files.push(toToolFile(path, patch, fileDiff, before, after, writeCreated ? 'added' : undefined, writeAdditions, writeAdditions !== undefined ? 0 : undefined, writeFallback));
  }
  const line = READ_TOOLS.has(name) ? positiveLine(input.offset) : name === 'lsp' ? positiveLine(input.line) : WRITE_TOOLS.has(name) ? 1 : DIFF_FILE_TOOLS.has(name) ? firstChangedLineFromDiff(files[0]?.patch) : undefined, isShell = SHELL_TOOLS.has(name), isCodeExec = CODE_EXEC_TOOLS.has(name);
  return {
    fleetTarget: (tool.slim === true && text(state.fleetTarget)) || fleetToolTarget(name, input, output),
    name, task, slim: tool.slim === true, status: text(state.status), title: text(state.title), description: text(input.description) || text(metadata.description) || text(state.title),
    input, path, line, active: isToolPartActive({ state: { status: state.status, time: clock } }),
    // Preserve raw incomplete streamed input rather than pretending it is parsed.
    streamingInput: typeof state.input === 'string' && !Object.keys(input).length ? state.input : '', command: isShell ? text(input.command) : '',
    code: isCodeExec ? text(input.code) : '', codeLanguage: isCodeExec ? (text(input.language).trim() || 'javascript') : '',
    exitCode: isShell ? (readMetadataExitCode(metadata) ?? readMetadataExitCode(record(tool.metadata))) : null, fields: fields(input), files,
    todos: TODO_TOOLS.has(name) ? list(input.todos ?? metadata.todos) : [], sessionID, agent: task ? resolveTaskAgentName(input, metadata, tool.metadata) : undefined,
    summary: task ? normalizeTaskSummaryEntries(metadata.summary ?? metadata.entries ?? metadata.tools ?? metadata.calls) : [], output: task ? prepareTaskOutputForDisplay(output) : output,
    error: text(state.error) || text(record(state.error).message), start: finiteNum(clock.start), end: finiteNum(clock.end),
  };
}
const firstNonEmptyLinePreview = (source: string, maxLength = 100): string => {
  const first = source.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '';
  return first.length <= maxLength ? first : `${first.slice(0, Math.max(1, maxLength - 1))}…`;
};
/** Display-only shortening never changes the source path passed to navigation. */
export function nativeToolDescription(d: ReturnType<typeof nativeToolDetails>, directory: string): string {
  if (d.fleetTarget && d.command) return d.description && !d.description.includes('fleet.mjs') ? d.description : '';
  // Web ToolPart summary for the question tool; the wording is not localized there either.
  if (d.name === 'question' && Array.isArray(d.input.questions)) return `Asked ${d.input.questions.length} question${d.input.questions.length !== 1 ? 's' : ''}`;
  if (d.name === 'lsp') {
    const op = text(d.input.operation) || 'lsp', dp = d.path ? shortenPath(d.path, directory) : '', line = positiveLine(d.input.line), char = finiteNum(d.input.character);
    if (op === 'workspaceSymbol') { const q = text(d.input.query).trim(); return q ? `${op} "${q}"` : op; }
    return !dp || op === 'documentSymbol' ? (dp ? `${op} ${dp}` : op) : `${op} ${dp}${line !== undefined && char !== undefined ? `:${line}:${Math.trunc(char)}` : ''}`;
  }
  const path = d.path || (d.files.length === 1 ? d.files[0].path : '');
  if (path) return shortenPath(path, directory);
  if (d.command) return formatShellCommandFirstLinePreview(d.command, 100);
  if (d.code) return (d.description && d.description.toLowerCase() !== 'execute' ? d.description : '') || firstNonEmptyLinePreview(d.code, 100);
  if (d.task) return d.description.slice(0, 80);
  if (SEARCH_TOOLS.has(d.name)) return d.description || text(d.input.pattern) || text(d.input.query);
  if (LIST_TOOLS.has(d.name)) { const dir = text(d.input.path); return d.description || (dir ? shortenPath(dir, directory) : ''); }
  return WEB_TOOLS.has(d.name) ? d.description || text(d.input.url) || text(d.input.URL) || text(d.input.query) : d.description;
}
/** Matches `nativeToolDescription` branches that render a file or directory path and should keep head + tail via middle ellipsis. */
export function nativeToolDescriptionIsPath(d: ReturnType<typeof nativeToolDetails>): boolean {
  if (d.name === 'question' && Array.isArray(d.input.questions)) return false;
  if (d.name === 'lsp') return (text(d.input.operation) || 'lsp') !== 'workspaceSymbol' && Boolean(d.path);
  if (d.path || (d.files.length === 1 && d.files[0].path)) return true;
  if (d.command || d.code || d.task || SEARCH_TOOLS.has(d.name)) return false;
  return LIST_TOOLS.has(d.name) && !d.description && Boolean(text(d.input.path));
}
const isValidCandidate = (v: string, max: number) => !!v && v.length <= max && !INVALID_PATH_CHARS.test(v) && !/[\\/]$/.test(v);
const looksLikeFilePath = (c: string) => { const v = c.trim(); return isValidCandidate(v, 512) && !/^[a-z][a-z\d+.-]*:\/\//i.test(v) && (/[\\/]/.test(v) ? !/\s{2,}/.test(v) : /^[A-Za-z0-9._-]+\.[A-Za-z0-9_-]{1,16}$/.test(v)); };
const looksLikeListLeafName = (c: string) => { const v = c.trim(); return isValidCandidate(v, 256) && !/\s{2,}/.test(v) && /^[A-Za-z0-9._@+-][A-Za-z0-9._@+\- ]*$/.test(v) && v.split(/\s+/).length <= 3; };
const joinSearchDir = (parent: string, seg: string) => seg.startsWith('/') ? resourcePath(seg) : parent ? resourcePath(`${parent.replace(/\/+$/, '')}/${seg}`) : seg;
const resolveSearchPath = (raw: string, directory: string, inputPath: string) => joinSearchDir(inputPath.startsWith('/') ? inputPath : directory, normSlash(raw).trim());
/** Parses structured file/line entries from grep/glob/list outputs so users can jump straight to file preview. */
export function nativeSearchFileMatches(details: ReturnType<typeof nativeToolDetails>, directory: string): NativeSearchFileMatch[] {
  if (!isFileSearchToolName(details.name) || details.slim || !details.output.trim()) return [];
  const inputPath = text(details.input.path).trim(), lines = details.output.split(/\r?\n/), matches: NativeSearchFileMatch[] = [], isList = LIST_TOOLS.has(details.name);
  const push = (resolved: string, i: number, line?: number, preview?: string) => matches.push({ key: line !== undefined ? `${resolved}:${line}:${i}` : `${resolved}:${i}`, path: resolved, displayPath: shortenPath(resolved, directory), ...(line !== undefined ? { line } : {}), ...(preview ? { preview } : {}) });
  const baseRoot = isList ? (inputPath ? resolveSearchPath(inputPath, directory, '') : directory ? resourcePath(directory) : '') : '', stack: Array<{ indent: number; dir: string }> = [];
  let unrecognized = 0, currentFile = '';
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!, trimmed = raw.trim(); if (!trimmed || MATCH_SUMMARY_LINE.test(trimmed)) continue;
    if (isList) {
      const indent = raw.length - raw.trimStart().length;
      if (/[\\/]$/.test(trimmed)) { const seg = trimmed.replace(/[\\/]+$/, ''); if (!seg || INVALID_PATH_CHARS.test(seg)) { if (++unrecognized > 2) return []; continue; } while (stack.length && stack.at(-1)!.indent >= indent) stack.pop(); stack.push({ indent, dir: joinSearchDir(stack.at(-1)?.dir ?? baseRoot, seg) }); continue; }
      while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
      const parent = stack.at(-1)?.dir ?? baseRoot;
      if (looksLikeFilePath(trimmed) || (stack.length > 0 && looksLikeListLeafName(trimmed))) { push(trimmed.startsWith('/') || parent ? joinSearchDir(parent, trimmed) : resolveSearchPath(trimmed, directory, inputPath), i); continue; }
    } else {
      // OpenCode grouped grep format: /path/to/file.ts: \n Line 42: matched content
      const groupedLine = currentFile ? /^\s*Line\s+(\d+):\s*(.*)$/i.exec(raw) : null;
      if (groupedLine) { push(currentFile, i, positiveLine(Number.parseInt(groupedLine[1]!, 10)), groupedLine[2]!.trim() || undefined); continue; }
      if (!/^[ \t]/.test(raw) && trimmed.endsWith(':') && looksLikeFilePath(trimmed.slice(0, -1))) { currentFile = resolveSearchPath(trimmed.slice(0, -1), directory, inputPath); continue; }
      currentFile = '';
      // Standard ripgrep / grep format: path:line(:col)?:preview
      const rg = /^([^:\s][^:]*?):(\d+)(?::\d+)?:\s*(.*)$/.exec(trimmed);
      if (rg && looksLikeFilePath(rg[1]!)) { push(resolveSearchPath(rg[1]!, directory, inputPath), i, positiveLine(Number.parseInt(rg[2]!, 10)), rg[3]!.trim() || undefined); continue; }
      // Glob / file-list format: one path per line
      if (looksLikeFilePath(trimmed)) { push(resolveSearchPath(trimmed, directory, inputPath), i); continue; }
    }
    if (++unrecognized > 2) return [];
  }
  return matches;
}
/** Structured projection for the search/find/list NativeSheet inspector. */
export function nativeSearchOutput(details: ReturnType<typeof nativeToolDetails>, directory: string): NativeSearchOutput {
  const matches = nativeSearchFileMatches(details, directory), byFile = new Map<string, NativeSearchFileGroup>();
  for (const m of matches) {
    const existing = byFile.get(m.path); if (existing) { existing.matches.push(m); continue; }
    const norm = normSlash(m.displayPath), slash = norm.lastIndexOf('/');
    byFile.set(m.path, { path: m.path, displayPath: m.displayPath, fileName: slash === -1 ? norm : norm.slice(slash + 1) || norm, dirPath: slash === -1 ? '' : norm.slice(0, slash), matches: [m] });
  }
  const groups = [...byFile.values()], rawPath = text(details.input.path).trim(), flags = [details.input.literal === true && 'literal', details.input.caseSensitive === false && 'ignore-case', details.input.hidden === true && 'hidden'].filter(Boolean) as string[];
  const truncationNote = details.output.split(/\r?\n/).map(l => l.trim()).find(l => !!l && TRUNCATION_LINE.test(l)) ?? '';
  return { kind: matches.some(i => i.line !== undefined || i.preview !== undefined) ? 'content' : 'files', pattern: text(details.input.pattern).trim() || text(details.input.query).trim(), scopePath: rawPath ? shortenPath(rawPath, directory) : '', rawPath, include: text(details.input.include).trim(), flags, matches, groups, fileCount: groups.length, matchCount: matches.length, truncated: !!truncationNote, truncationNote, rawOutput: details.output };
}
/** Web ToolPart question-tool body: parsed Q&A, else the asked questions from input, else awaiting. Failed calls have no question body. */
export function nativeQuestionBody(details: ReturnType<typeof nativeToolDetails>): NativeQuestionBody | null {
  if (details.name !== 'question') return null;
  if (details.status === 'completed' && details.output) { const parsed = parseQuestionOutput(details.output); if (parsed?.length) return { kind: 'answers', items: parsed }; }
  if (details.status === 'error') return null;
  const items = list(details.input.questions).map(i => ({ header: text(i.header), question: text(i.question), options: list(i.options).map(o => text(o.label)).filter(Boolean) }));
  return items.length ? { kind: 'questions', items } : { kind: 'awaiting' };
}
const displayCount = (v: number | undefined): number | null => { const n = finiteNum(v); return n !== undefined ? Math.max(0, Math.trunc(n)) : null; }, combineCount = (a: number | null, b: number | null) => a === null ? b : b === null ? a : a + b;
/** Shared O(1)-cached per-tool line diff totals for NSH rows, matching Web ToolPart and group headers. */
export function nativeToolLineDiffTotals(tool: Row, normalizedName: string): { added: number; removed: number; showZero: boolean } | undefined {
  if (!DIFF_FILE_TOOLS.has(normalizedName)) return undefined;
  const totals = getToolPartLineDiffTotals(tool);
  if (totals.added === 0 && totals.removed === 0) return undefined;
  return { added: totals.added, removed: totals.removed, showZero: !WRITE_TOOLS.has(normalizedName) };
}
/** Same per-file basename row as Web `getMultiFileDescription`. Empty means the single-line description and total stay. */
export function nativeMultiFileEntries(details: ReturnType<typeof nativeToolDetails>): NativeMultiFileEntry[] {
  if (details.name !== 'apply_patch' || details.files.length <= 1) return [];
  const entries = new Map<string, NativeMultiFileEntry>();
  for (const f of details.files) {
    if (!f.path) continue;
    const added = displayCount(f.additions), removed = displayCount(f.deletions), existing = entries.get(f.path);
    if (existing) { existing.added = combineCount(existing.added, added); existing.removed = combineCount(existing.removed, removed); }
    else entries.set(f.path, { path: f.path, name: normSlash(f.path).split('/').pop() || f.path, added, removed });
  }
  return [...entries.values()];
}
