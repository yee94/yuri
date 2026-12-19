// Dependency-free `read` / `write` / `edit` / `bash` coding tools and SKILL.md
// discovery for one assistant workspace.
import { guard } from 'radashi';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, appendFile, lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSkillMarkdown } from '../../core/skill-markdown.ts';
import type { ContactAssistantSnapshot, ContactToolDefinition, ContactToolResult } from './harness-types.ts';
import { CONTACT_TOOL_TIMEOUT_MS } from './tool-execution.ts';

const EXTERNAL_SKILL_ROOTS = Object.freeze(['.claude', '.agents']);

export const PI_CODING_TOOL_NAMES = Object.freeze(['read', 'write', 'edit', 'bash'] as const);
const PI_CODING_TOOL_NAME_SET = new Set<string>(PI_CODING_TOOL_NAMES);

export function isPiCodingToolName(name: unknown): boolean {
  return typeof name === 'string' && PI_CODING_TOOL_NAME_SET.has(name);
}

export function resolveAssistantCwd(assistant: Partial<ContactAssistantSnapshot> | null | undefined): string | null {
  if (assistant?.workspacePath === null) return os.homedir();
  for (const value of [assistant?.effectiveWorkspacePath, assistant?.workspacePath]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/** Global ~/.claude/skills + ~/.agents/skills, then this project cwd (.claude then .agents). Later dirs win on name. */
export function collectAssistantSkillDirectories(cwd: string | null | undefined, { homeDir = os.homedir() }: { homeDir?: string } = {}): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const push = (dir: string) => {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    dirs.push(resolved);
  };
  const home = typeof homeDir === 'string' && homeDir.trim() ? path.resolve(homeDir.trim()) : os.homedir();
  for (const root of EXTERNAL_SKILL_ROOTS) push(path.join(home, root, 'skills'));
  if (typeof cwd === 'string' && cwd.trim()) {
    const project = path.resolve(cwd.trim());
    for (const root of EXTERNAL_SKILL_ROOTS) push(path.join(project, root, 'skills'));
  }
  return dirs;
}

export function mergeSkillsByName<T extends { readonly name?: string }>(skills: ReadonlyArray<T> | null | undefined): T[] {
  const map = new Map<string, T>();
  for (const skill of Array.isArray(skills) ? (skills as T[]) : []) {
    const name = typeof skill?.name === 'string' ? skill.name.trim() : '';
    if (!name) continue;
    map.set(name, skill);
  }
  return [...map.values()];
}

// ---------------------------------------------------------------- skills

export interface AssistantSkill {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
  readonly disableModelInvocation: boolean;
}

interface IgnoreRule {
  readonly negated: boolean;
  readonly pattern: RegExp;
}

const IGNORE_FILE_NAMES = ['.gitignore', '.ignore', '.fdignore'];

const globToRegExp = (glob: string): string => {
  let source = '';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === '*' && glob[index + 1] === '*') {
      if (glob[index + 2] === '/') {
        source += '(?:.*/)?';
        index += 2;
      } else {
        source += '.*';
        index += 1;
      }
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else if (char === '[' && glob.indexOf(']', index + 1) > index) {
      const end = glob.indexOf(']', index + 1);
      source += `[${glob.slice(index + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
      index = end;
    } else if (char === '\\' && index + 1 < glob.length) {
      index += 1;
      source += glob[index]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return source;
};

/** gitignore-style rule from a line found in `prefix` (relative to the skill root). */
const parseIgnoreRule = (line: string, prefix: string): IgnoreRule | null => {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  let pattern = trimmed;
  const negated = pattern.startsWith('!');
  if (negated || pattern.startsWith('\\!')) pattern = pattern.slice(1);
  if (pattern.startsWith('/')) pattern = pattern.slice(1);
  pattern = `${prefix}${pattern}`;
  const directoryOnly = pattern.endsWith('/');
  if (directoryOnly) pattern = pattern.slice(0, -1);
  if (!pattern) return null;
  const anchor = pattern.includes('/') ? '^' : '(?:^|/)';
  return guard(() => ({ negated, pattern: new RegExp(`${anchor}${globToRegExp(pattern)}${directoryOnly ? '/' : '/?'}$`) })) ?? null;
};

const isIgnored = (rules: ReadonlyArray<IgnoreRule>, relative: string) =>
  rules.reduce((ignored, rule) => (rule.pattern.test(relative) ? !rule.negated : ignored), false);

const resolveKind = async (target: string): Promise<'file' | 'directory' | undefined> => {
  return guard(async () => {
    let info = await lstat(target);
    if (info.isSymbolicLink()) info = await lstat(await realpath(target));
    return info.isFile() ? 'file' : info.isDirectory() ? 'directory' : undefined;
  });
};

const loadSkillFromFile = async (filePath: string, parentDirName: string): Promise<AssistantSkill | null> => {
  try {
    const { metadata: frontmatter } = parseSkillMarkdown(await readFile(filePath, 'utf8'));
    const description = typeof frontmatter.description === 'string' ? frontmatter.description : '';
    if (!description.trim()) return null;
    return {
      name: typeof frontmatter.name === 'string' && frontmatter.name ? frontmatter.name : parentDirName,
      description,
      filePath,
      disableModelInvocation: frontmatter['disable-model-invocation'] === true,
    };
  } catch {
    return null;
  }
};

const loadSkillsFromDirectory = async (
  dir: string,
  includeRootFiles: boolean,
  rules: IgnoreRule[],
  rootDir: string,
  skills: AssistantSkill[],
): Promise<void> => {
  const relative = (target: string) => path.relative(rootDir, target).split(path.sep).join('/');
  const prefix = relative(dir) ? `${relative(dir)}/` : '';
  for (const filename of IGNORE_FILE_NAMES) {
    const content = await readFile(path.join(dir, filename), 'utf8').catch(() => '');
    for (const line of content.split(/\r?\n/)) {
      const rule = parseIgnoreRule(line, prefix);
      if (rule) rules.push(rule);
    }
  }
  const entries = await readdir(dir).catch(() => [] as string[]);
  const declared = path.join(dir, 'SKILL.md');
  if (entries.includes('SKILL.md') && (await resolveKind(declared)) === 'file' && !isIgnored(rules, relative(declared))) {
    const skill = await loadSkillFromFile(declared, path.basename(dir));
    if (skill) skills.push(skill);
    return;
  }
  for (const name of entries.sort((a, b) => a.localeCompare(b))) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    const full = path.join(dir, name);
    const kind = await resolveKind(full);
    if (!kind || isIgnored(rules, kind === 'directory' ? `${relative(full)}/` : relative(full))) continue;
    if (kind === 'directory') await loadSkillsFromDirectory(full, false, rules, rootDir, skills);
    else if (includeRootFiles && name.endsWith('.md')) {
      const skill = await loadSkillFromFile(full, path.basename(dir));
      if (skill) skills.push(skill);
    }
  }
};

export async function loadAssistantSkills(dirs: ReadonlyArray<string>): Promise<AssistantSkill[]> {
  const skills: AssistantSkill[] = [];
  for (const dir of dirs) {
    if ((await resolveKind(dir)) !== 'directory') continue;
    await loadSkillsFromDirectory(dir, true, [], dir, skills);
  }
  return skills;
}

const escapeXml = (value: string) => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');

export function formatSkillsForSystemPrompt(skills: ReadonlyArray<AssistantSkill>): string {
  const visible = skills.filter((skill) => !skill.disableModelInvocation);
  if (visible.length === 0) return '';
  return [
    'The following skills provide specialized instructions for specific tasks.',
    'Read the full skill file when the task matches its description.',
    'When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.',
    '',
    '<available_skills>',
    ...visible.flatMap((skill) => [
      '  <skill>',
      `    <name>${escapeXml(skill.name)}</name>`,
      `    <description>${escapeXml(skill.description)}</description>`,
      `    <location>${escapeXml(skill.filePath)}</location>`,
      '  </skill>',
    ]),
    '</available_skills>',
  ].join('\n');
}

// ---------------------------------------------------------------- truncation

const MAX_LINES = 2000;
const MAX_BYTES = 50 * 1024;

const byteLength = (value: string) => Buffer.byteLength(value, 'utf8');

const formatSize = (bytes: number) => bytes < 1024
  ? `${bytes}B`
  : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${(bytes / (1024 * 1024)).toFixed(1)}MB`;

const countedLines = (content: string) => {
  if (!content) return [];
  const lines = content.split('\n');
  if (content.endsWith('\n')) lines.pop();
  return lines;
};

const trimToLastBytes = (text: string, maxBytes: number) => {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength <= maxBytes) return text;
  let start = bytes.byteLength - maxBytes;
  while (start < bytes.byteLength && (bytes[start]! & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString('utf8');
};

export const truncateHead = (content: string) => {
  const lines = countedLines(content);
  if (lines.length <= MAX_LINES && byteLength(content) <= MAX_BYTES) {
    return { content, truncated: false, truncatedBy: null, outputLines: lines.length, firstLineExceedsLimit: false };
  }
  if (byteLength(lines[0]!) > MAX_BYTES) {
    return { content: '', truncated: true, truncatedBy: 'bytes' as const, outputLines: 0, firstLineExceedsLimit: true };
  }
  const output: string[] = [];
  let bytes = 0;
  let truncatedBy: 'lines' | 'bytes' = 'lines';
  for (let index = 0; index < lines.length && index < MAX_LINES; index += 1) {
    const size = byteLength(lines[index]!) + (index > 0 ? 1 : 0);
    if (bytes + size > MAX_BYTES) {
      truncatedBy = 'bytes';
      break;
    }
    output.push(lines[index]!);
    bytes += size;
  }
  return { content: output.join('\n'), truncated: true, truncatedBy, outputLines: output.length, firstLineExceedsLimit: false };
};

const truncateTail = (content: string) => {
  const lines = countedLines(content);
  if (lines.length <= MAX_LINES && byteLength(content) <= MAX_BYTES) {
    return { content, truncatedBy: null, outputLines: lines.length, outputBytes: byteLength(content), lastLinePartial: false };
  }
  const output: string[] = [];
  let bytes = 0;
  let truncatedBy: 'lines' | 'bytes' = 'lines';
  let lastLinePartial = false;
  for (let index = lines.length - 1; index >= 0 && output.length < MAX_LINES; index -= 1) {
    const size = byteLength(lines[index]!) + (output.length > 0 ? 1 : 0);
    if (bytes + size > MAX_BYTES) {
      truncatedBy = 'bytes';
      if (output.length === 0) {
        output.unshift(trimToLastBytes(lines[index]!, MAX_BYTES));
        lastLinePartial = true;
      }
      break;
    }
    output.unshift(lines[index]!);
    bytes += size;
  }
  const joined = output.join('\n');
  return { content: joined, truncatedBy, outputLines: output.length, outputBytes: byteLength(joined), lastLinePartial };
};

// ---------------------------------------------------------------- paths and files

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

const resolveToolPath = (cwd: string, value: string) => {
  let next = value.replace(UNICODE_SPACES, ' ');
  if (next.startsWith('@')) next = next.slice(1);
  if (next === '~') next = os.homedir();
  else if (next.startsWith('~/') || (process.platform === 'win32' && next.startsWith('~\\'))) next = path.join(os.homedir(), next.slice(2));
  else if (next.startsWith('file://')) {
    try {
      next = fileURLToPath(next);
    } catch {
      // Keep malformed URLs as ordinary paths.
    }
  }
  return path.resolve(cwd, next);
};

const exists = (target: string) => access(target, constants.F_OK).then(() => true, () => false);

/** macOS screenshot names and NFD filenames differ from what a model types. */
const resolveReadPath = async (cwd: string, value: string) => {
  const resolved = resolveToolPath(cwd, value);
  const variants = new Set([
    resolved,
    resolved.replace(/ (AM|PM)\./gi, '\u202F$1.'),
    resolved.normalize('NFD'),
    resolved.replace(/'/g, '\u2019'),
    resolved.normalize('NFD').replace(/'/g, '\u2019'),
  ]);
  for (const variant of variants) {
    if (await exists(variant)) return variant;
  }
  return resolved;
};

const imageMimeType = (bytes: Buffer): string | undefined => {
  const ascii = (offset: number, text: string) => bytes.subarray(offset, offset + text.length).toString('latin1') === text;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return bytes[3] === 0xf7 ? undefined : 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    if (bytes.length < 16 || bytes.readUInt32BE(8) !== 13 || !ascii(12, 'IHDR')) return undefined;
    for (let offset = 8; offset + 8 <= bytes.length; offset += 12 + bytes.readUInt32BE(offset)) {
      if (ascii(offset + 4, 'acTL')) return undefined;
      if (ascii(offset + 4, 'IDAT')) break;
    }
    return 'image/png';
  }
  if (ascii(0, 'GIF')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  if (ascii(0, 'BM') && bytes.length >= 30) {
    const header = bytes.readUInt32LE(14);
    const planes = header === 12 ? 22 : header >= 40 && header <= 124 ? 26 : 0;
    if (planes && bytes.readUInt16LE(planes) === 1 && [1, 4, 8, 16, 24, 32].includes(bytes.readUInt16LE(planes + 2))) return 'image/bmp';
  }
  return undefined;
};

const textResult = (text: string, details?: unknown): ContactToolResult => ({ content: [{ type: 'text', text }], details });

const throwIfAborted = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new Error('Operation aborted');
};

const readFileTool = async (cwd: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<ContactToolResult> => {
  const requested = params.path as string;
  const offset = params.offset as number | undefined;
  const limit = params.limit as number | undefined;
  throwIfAborted(signal);
  const bytes = await readFile(await resolveReadPath(cwd, requested), { signal });
  const mimeType = imageMimeType(bytes);
  if (mimeType === 'image/bmp') {
    return textResult('Read image file [image/bmp]\n[Image omitted: configure an imageProcessor to convert BMP images.]');
  }
  if (mimeType) {
    const image = { type: 'image', data: bytes.toString('base64'), mimeType };
    return { content: [{ type: 'text', text: `Read image file [${mimeType}]` }, image as never] };
  }
  const lines = new TextDecoder().decode(bytes).split('\n');
  const start = offset ? Math.max(0, offset - 1) : 0;
  const startDisplay = start + 1;
  if (start >= lines.length) throw new Error(`Offset ${offset} is beyond end of file (${lines.length} lines total)`);
  const end = limit !== undefined ? Math.min(start + limit, lines.length) : lines.length;
  const truncation = truncateHead(lines.slice(start, end).join('\n'));
  if (truncation.firstLineExceedsLimit) {
    return textResult(`[Line ${startDisplay} is ${formatSize(byteLength(lines[start]!))}, exceeds ${formatSize(MAX_BYTES)} limit. Use bash: sed -n '${startDisplay}p' ${requested} | head -c ${MAX_BYTES}]`, { truncation });
  }
  if (truncation.truncated) {
    const endDisplay = startDisplay + truncation.outputLines - 1;
    const reason = truncation.truncatedBy === 'lines' ? '' : ` (${formatSize(MAX_BYTES)} limit)`;
    return textResult(`${truncation.content}\n\n[Showing lines ${startDisplay}-${endDisplay} of ${lines.length}${reason}. Use offset=${endDisplay + 1} to continue.]`, { truncation });
  }
  if (limit !== undefined && end < lines.length) {
    return textResult(`${truncation.content}\n\n[${lines.length - end} more lines in file. Use offset=${end + 1} to continue.]`);
  }
  return textResult(truncation.content);
};

// ---------------------------------------------------------------- edit

const normalizeToLF = (text: string) => text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

const normalizeForFuzzyMatch = (text: string) => text
  .normalize('NFKC')
  .split('\n')
  .map((line) => line.trimEnd())
  .join('\n')
  .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
  .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
  .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
  .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');

interface Replacement {
  readonly editIndex: number;
  readonly start: number;
  readonly length: number;
  readonly newText: string;
}

const applyReplacements = (content: string, replacements: ReadonlyArray<Replacement>, offset = 0) =>
  replacements.reduceRight((result, { start, length, newText }) => (
    result.slice(0, start - offset) + newText + result.slice(start - offset + length)
  ), content);

/** Rewrite only the touched lines from the fuzzy view; keep every other original line byte for byte. */
const applyPreservingUnchangedLines = (original: string, base: string, replacements: ReadonlyArray<Replacement>) => {
  const split = (content: string) => content.match(/[^\n]*\n|[^\n]+/g) ?? [];
  const originalLines = split(original);
  let offset = 0;
  const spans = split(base).map((line) => ({ start: offset, end: (offset += line.length) }));
  if (originalLines.length !== spans.length) throw new Error('Cannot preserve unchanged lines because the base content has a different line count.');
  const groups: Array<{ startLine: number; endLine: number; replacements: Replacement[] }> = [];
  for (const replacement of replacements) {
    const startLine = spans.findIndex((span) => replacement.start >= span.start && replacement.start < span.end);
    let endLine = startLine;
    while (endLine >= 0 && endLine < spans.length && spans[endLine]!.end < replacement.start + replacement.length) endLine += 1;
    if (startLine < 0 || endLine >= spans.length) throw new Error('Replacement range is outside the base content.');
    const current = groups.at(-1);
    if (current && startLine < current.endLine) {
      current.endLine = Math.max(current.endLine, endLine + 1);
      current.replacements.push(replacement);
    } else groups.push({ startLine, endLine: endLine + 1, replacements: [replacement] });
  }
  let next = 0;
  let result = '';
  for (const group of groups) {
    const from = spans[group.startLine]!.start;
    result += originalLines.slice(next, group.startLine).join('');
    result += applyReplacements(base.slice(from, spans[group.endLine - 1]!.end), group.replacements, from);
    next = group.endLine;
  }
  return result + originalLines.slice(next).join('');
};

/** All edits match the same original content, then apply back to front. */
const applyEdits = (content: string, edits: ReadonlyArray<{ oldText: string; newText: string }>, file: string, exact = false) => {
  const normalized = edits.map((edit) => ({ oldText: normalizeToLF(edit.oldText), newText: normalizeToLF(edit.newText) }));
  const total = normalized.length;
  normalized.forEach((edit, index) => {
    if (edit.oldText) return;
    throw new Error(total === 1 ? `oldText must not be empty in ${file}.` : `edits[${index}].oldText must not be empty in ${file}.`);
  });
  const fuzzy = !exact && normalized.some((edit) => !content.includes(edit.oldText));
  const base = fuzzy ? normalizeForFuzzyMatch(content) : content;
  const matches = normalized.map((edit, editIndex): Replacement => {
    let start = base.indexOf(edit.oldText);
    let length = edit.oldText.length;
    if (start === -1 && !exact) {
      const needle = normalizeForFuzzyMatch(edit.oldText);
      start = normalizeForFuzzyMatch(base).indexOf(needle);
      length = needle.length;
    }
    if (start === -1) {
      throw new Error(total === 1
        ? `Could not find the exact text in ${file}. The old text must match exactly including all whitespace and newlines.`
        : `Could not find edits[${editIndex}] in ${file}. The oldText must match exactly including all whitespace and newlines.`);
    }
    if (exact) {
      if (base.indexOf(edit.oldText, start + 1) !== -1) throw new Error(`edits[${editIndex}] must match unique text in ${file}.`);
      return { editIndex, start, length, newText: edit.newText };
    }
    const occurrences = normalizeForFuzzyMatch(base).split(normalizeForFuzzyMatch(edit.oldText)).length - 1;
    if (occurrences > 1) {
      throw new Error(total === 1
        ? `Found ${occurrences} occurrences of the text in ${file}. The text must be unique. Please provide more context to make it unique.`
        : `Found ${occurrences} occurrences of edits[${editIndex}] in ${file}. Each oldText must be unique. Please provide more context to make it unique.`);
    }
    return { editIndex, start, length, newText: edit.newText };
  }).sort((a, b) => a.start - b.start);
  for (let index = 1; index < matches.length; index += 1) {
    const previous = matches[index - 1]!;
    const current = matches[index]!;
    if (previous.start + previous.length > current.start) {
      throw new Error(`edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${file}. Merge them into one edit or target disjoint regions.`);
    }
  }
  const next = fuzzy ? applyPreservingUnchangedLines(content, base, matches) : applyReplacements(base, matches);
  if (next === content) {
    throw new Error(total === 1
      ? `No changes made to ${file}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`
      : `No changes made to ${file}. The replacements produced identical content.`);
  }
  return next;
};

export const editFileTool = async (target: string, requested: string, edits: ReadonlyArray<{ oldText: string; newText: string }>, signal?: AbortSignal, exact = false) => {
  throwIfAborted(signal);
  const accessError = (error: unknown) => new Error(`Could not edit file: ${requested}. Error code: ${(error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not_found' : (error as NodeJS.ErrnoException).code}.`, { cause: error });
  const info = await lstat(target).catch((error) => { throw accessError(error); });
  if (!info.isFile() && !info.isSymbolicLink()) throw new Error(`Could not edit file: ${requested}. Path is not a file.`);
  const raw = exact ? await readUtf8Text(target, signal) : await readFile(target, { encoding: 'utf8', signal }).catch((error) => { throw accessError(error); });
  throwIfAborted(signal);
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const content = raw.slice(bom.length);
  const crlf = content.indexOf('\r\n');
  const ending = crlf !== -1 && crlf < content.indexOf('\n') ? '\r\n' : '\n';
  const next = applyEdits(normalizeToLF(content), edits, requested, exact);
  throwIfAborted(signal);
  await writeFile(target, bom + (ending === '\r\n' ? next.replace(/\n/g, '\r\n') : next), { encoding: 'utf8', signal }).catch((error) => { throw accessError(error); });
  throwIfAborted(signal);
  return textResult(`Successfully replaced ${edits.length} block(s) in ${requested}.`);
};

export async function readUtf8Text(target: string, signal?: AbortSignal) {
  const bytes = await readFile(target, { signal });
  if (bytes.includes(0)) throw new Error('Expected a UTF-8 text file.');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

// ---------------------------------------------------------------- bash

const EXIT_STDIO_GRACE_MS = 100;
const UPDATE_THROTTLE_MS = 100;

const killProcessTree = (pid: number) => {
  if (process.platform === 'win32') {
    spawn(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', detached: true, windowsHide: true })
      .on('error', () => {});
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Process already dead.
    }
  }
};

const resolveShell = async () => {
  if (process.platform === 'win32') {
    for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (root && await exists(`${root}\\Git\\bin\\bash.exe`)) return `${root}\\Git\\bin\\bash.exe`;
    }
    return 'bash.exe';
  }
  return await exists('/bin/bash') ? '/bin/bash' : 'sh';
};

/** Resolve on exit even when a background grandchild keeps the pipes open. */
const waitForExit = (child: ChildProcess) => new Promise<number | null>((resolve, reject) => {
  let idle: NodeJS.Timeout | undefined;
  let exitCode: number | null = null;
  let exited = false;
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(idle);
    child.stdout?.destroy();
    child.stderr?.destroy();
    resolve(exitCode);
  };
  const arm = () => {
    if (!exited || settled) return;
    clearTimeout(idle);
    idle = setTimeout(finish, EXIT_STDIO_GRACE_MS);
  };
  child.stdout?.on('data', arm);
  child.stderr?.on('data', arm);
  child.once('error', reject);
  child.once('exit', (code) => {
    exited = true;
    exitCode = code;
    arm();
  });
  child.once('close', (code) => {
    exitCode = code;
    finish();
  });
});

export function resolveBashTimeoutSeconds(requested: unknown): number {
  const cap = CONTACT_TOOL_TIMEOUT_MS / 1000;
  return requested === undefined ? cap : Math.min(requested as number, cap);
}

const runBash = async (
  cwd: string,
  activePids: Set<number>,
  command: string,
  timeout: number,
  signal?: AbortSignal,
  onUpdate?: (partial: unknown) => void,
): Promise<ContactToolResult> => {
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('Invalid timeout: must be a finite number of seconds');
  throwIfAborted(signal);
  const shell = await resolveShell();
  if (!await exists(cwd)) throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
  throwIfAborted(signal);

  let tail = '';
  let totalBytes = 0;
  let completedLines = 0;
  let openLineBytes = 0;
  let fullOutputPath: string | undefined;
  let writes: Promise<unknown> = Promise.resolve();
  let lastUpdateAt = 0;
  const totalLines = () => completedLines + (openLineBytes > 0 ? 1 : 0);
  const overflowed = () => totalBytes > MAX_BYTES || totalLines() > MAX_LINES;
  const onChunk = (chunk: string) => {
    // Strip control bytes (keeping tab/newline) so binary output cannot corrupt the transcript.
    const text = chunk.replace(/[\x00-\x08\x0b-\x1f\ufff9-\ufffb]/g, '');
    totalBytes += byteLength(text);
    completedLines += text.split('\n').length - 1;
    const lastNewline = text.lastIndexOf('\n');
    openLineBytes = lastNewline >= 0 ? byteLength(text.slice(lastNewline + 1)) : openLineBytes + byteLength(text);
    tail += text;
    if (fullOutputPath) {
      const file = fullOutputPath;
      writes = writes.then(() => appendFile(file, text));
    } else if (overflowed()) {
      const file = path.join(os.tmpdir(), `bash-${randomUUID()}.log`);
      const initial = tail;
      fullOutputPath = file;
      writes = writes.then(() => writeFile(file, initial, { mode: 0o600 }));
    }
    writes.catch(() => {});
    tail = trimToLastBytes(tail, MAX_BYTES * 2);
    if (onUpdate && Date.now() - lastUpdateAt >= UPDATE_THROTTLE_MS) {
      lastUpdateAt = Date.now();
      onUpdate({ content: [{ type: 'text', text: truncateTail(tail).content }], details: { fullOutputPath } });
    }
  };

  onUpdate?.({ content: [], details: undefined });
  const child = spawn(shell, ['-c', command], {
    cwd,
    detached: process.platform !== 'win32',
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (child.pid) activePids.add(child.pid);
  let timedOut = false;
  const kill = () => {
    if (child.pid) killProcessTree(child.pid);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, timeout * 1000);
  signal?.addEventListener('abort', kill, { once: true });
  child.stdout?.setEncoding('utf8').on('data', onChunk);
  child.stderr?.setEncoding('utf8').on('data', onChunk);
  let exitCode: number | null;
  try {
    exitCode = await waitForExit(child);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', kill);
    if (child.pid) activePids.delete(child.pid);
  }
  await writes;

  const truncated = overflowed();
  const truncation = truncateTail(tail);
  let output = truncated ? truncation.content : tail;
  let details: unknown;
  if (truncated) {
    details = { truncation: { ...truncation, truncated, totalLines: totalLines(), totalBytes }, fullOutputPath };
    const end = totalLines();
    const start = end - truncation.outputLines + 1;
    if (truncation.lastLinePartial) {
      output += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${end} (line is ${formatSize(openLineBytes)}). Full output: ${fullOutputPath}]`;
    } else {
      const reason = (truncation.truncatedBy ?? (totalBytes > MAX_BYTES ? 'bytes' : 'lines')) === 'lines' ? '' : ` (${formatSize(MAX_BYTES)} limit)`;
      output += `\n\n[Showing lines ${start}-${end} of ${end}${reason}. Full output: ${fullOutputPath}]`;
    }
  }
  const withStatus = (status: string) => `${output ? `${output}\n\n` : ''}${status}`;
  if (timedOut) throw new Error(withStatus(`Command timed out after ${timeout} seconds`));
  if (signal?.aborted) throw new Error(withStatus('Command aborted'));
  if (exitCode !== null && exitCode !== 0) throw new Error(withStatus(`Command exited with code ${exitCode}`));
  return textResult(output || '(no output)', details);
};

// ---------------------------------------------------------------- runtime

const stringProperty = (description: string) => ({ type: 'string', description });
const numberProperty = (description: string) => ({ type: 'number', description });

export function formatPiCodingPrompt({ cwd, skillsPrompt = '' }: { cwd?: string | null; skillsPrompt?: string } = {}): string {
  if (typeof cwd !== 'string' || !cwd.trim()) return '';
  return [
    `Working directory: ${cwd}`,
    'You have application-owned pi coding tools in this directory: read, write, edit, bash.',
    'Use this directory as the starting point for workspace discovery and small, bounded tasks. Substantial implementation belongs in a worker session via assign_session; keep this contact focused on conversation, coordination, and reporting results.',
    'For Yuri operations, load the applicable skill when advertised, then use the mounted operation tools and load_tools. Do not reverse-engineer internal HTTP routes or read application databases/configuration to bypass an unavailable operation. If the supported tools cannot perform the requested change, report that precise limitation instead of searching for a hidden API.',
    'Keep file discovery bounded: choose one relevant project and a narrow subdirectory before searching. Never recursively grep the home directory, all of ~/Code, application data/config directories, or dependency trees. Exclude node_modules, .git, build output and caches in the search command itself; piping through grep -v or head does not bound the scan. Set an explicit short bash timeout (normally 10–20 seconds) for every lookup. If it times out or fails, narrow the scope or ask for the missing target; do not repeat or expand a stalled scan.',
    'When a message references an attachment as an absolute file path, that file is user-provided input stored on this machine: read or process that exact path with read/bash (for example unzip -l, pdftotext, file, head). The application-data restriction above does not apply to attachment paths the user sent you.',
    'These workspace tools are application-owned. Use read on the path of a matching workspace skill listed below. For skills advertised by the skill tool, load them by ID. Use only granted tools.',
    'This is your working directory. Ignore any other cwd from the environment, including temporary generator workspaces under /var/folders or os.tmpdir.',
    'When the user asks pwd, the current directory, or to look at files, call bash/read yourself. Never say you have no terminal or cannot read or write files.',
    'Skills are merged from ~/.claude/skills, ~/.agents/skills, and this project\'s .claude/skills plus .agents/skills (project wins on name). Read a skill file when the task matches its description.',
    typeof skillsPrompt === 'string' && skillsPrompt.trim() ? skillsPrompt.trim() : '',
  ].filter(Boolean).join('\n');
}

export interface PiCodingRuntime {
  readonly cwd: string;
  readonly tools: ContactToolDefinition[];
  readonly skillsPrompt: string;
  readonly close: () => Promise<void>;
}

export async function createPiCodingRuntime(cwd: string, { homeDir = os.homedir() }: { homeDir?: string } = {}): Promise<PiCodingRuntime | null> {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  const resolved = cwd.trim();
  const activePids = new Set<number>();
  const mutations = new Map<string, Promise<unknown>>();
  /** Serialize mutations that target the same file. */
  const mutate = async <T>(target: string, work: () => Promise<T>): Promise<T> => {
    const key = await realpath(target).catch(() => target);
    const next = (mutations.get(key) ?? Promise.resolve()).then(work, work);
    mutations.set(key, next.catch(() => {}));
    return next;
  };
  const tool = (
    name: string,
    description: string,
    required: string[],
    properties: Record<string, unknown>,
    execute: ContactToolDefinition['execute'],
  ): ContactToolDefinition => ({ name, label: name, description, parameters: { type: 'object', required, properties }, execute });

  const tools = [
    tool(
      'read',
      `Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to ${MAX_LINES} lines or ${MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.`,
      ['path'],
      {
        path: stringProperty('Path to the file to read (relative or absolute)'),
        offset: numberProperty('Line number to start reading from (1-indexed)'),
        limit: numberProperty('Maximum number of lines to read'),
      },
      (_id, params, signal) => readFileTool(resolved, params, signal),
    ),
    tool(
      'write',
      "Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
      ['path', 'content'],
      {
        path: stringProperty('Path to the file to write (relative or absolute)'),
        content: stringProperty('Content to write to the file'),
      },
      async (_id, params, signal) => {
        const requested = params.path as string;
        const content = params.content as string;
        const target = resolveToolPath(resolved, requested);
        return mutate(target, async () => {
          throwIfAborted(signal);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, content, { encoding: 'utf8', signal });
          throwIfAborted(signal);
          return textResult(`Successfully wrote ${content.length} bytes to ${requested}`);
        });
      },
    ),
    tool(
      'edit',
      'Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.',
      ['path', 'edits'],
      {
        path: stringProperty('Path to the file to edit (relative or absolute)'),
        edits: {
          type: 'array',
          description: 'One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.',
          items: {
            type: 'object',
            required: ['oldText', 'newText'],
            properties: {
              oldText: stringProperty('Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.'),
              newText: stringProperty('Replacement text for this targeted edit.'),
            },
          },
        },
      },
      async (_id, params, signal) => {
        const requested = params.path as string;
        const edits = params.edits as Array<{ oldText: string; newText: string }>;
        if (!Array.isArray(edits) || edits.length === 0) throw new Error('Edit tool input is invalid. edits must contain at least one replacement.');
        const target = resolveToolPath(resolved, requested);
        return mutate(target, () => editFileTool(target, requested, edits, signal));
      },
    ),
    tool(
      'bash',
      `Execute a bash command in the current working directory. Returns stdout and stderr. Output is truncated to last ${MAX_LINES} lines or ${MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.`,
      ['command'],
      {
        command: stringProperty('Bash command to execute'),
        timeout: {
          type: 'number',
          exclusiveMinimum: 0,
          maximum: CONTACT_TOOL_TIMEOUT_MS / 1000,
          default: CONTACT_TOOL_TIMEOUT_MS / 1000,
          description: 'Timeout in seconds. Defaults to 300; maximum 300 seconds.',
        },
      },
      (_id, params, signal, onUpdate) => runBash(resolved, activePids, params.command as string, resolveBashTimeoutSeconds(params.timeout), signal, onUpdate),
    ),
  ];

  let skillsPrompt = '';
  try {
    skillsPrompt = formatSkillsForSystemPrompt(mergeSkillsByName(await loadAssistantSkills(collectAssistantSkillDirectories(resolved, { homeDir }))));
  } catch {
    skillsPrompt = '';
  }
  return {
    cwd: resolved,
    tools,
    skillsPrompt,
    close: async () => {
      for (const pid of activePids) killProcessTree(pid);
      activePids.clear();
    },
  };
}
