import type { IconName } from '../ui/src/components/icon/icons';
import { record, text, type Row } from './model';

export type PermissionDecision = 'once' | 'always' | 'reject';
export type PermissionToolKind = 'bash' | 'edit' | 'write' | 'webfetch' | 'generic';
export type PermissionDraft = { noteOpen: boolean; note: string };
export const EMPTY_PERMISSION_DRAFT: PermissionDraft = { noteOpen: false, note: '' };

export type PermissionRequestItem = {
  id: string;
  sessionID: string;
  permission: string;
  patterns: string[];
  always: string[];
  metadata: Row;
};

export type PermissionDiffLine = {
  kind: 'hunk' | 'added' | 'removed' | 'meta' | 'context';
  text: string;
};

export type PermissionCodeBlock =
  | { kind: 'command'; text: string; header?: string }
  | { kind: 'diff'; lines: PermissionDiffLine[]; header?: string; truncatedLines: number }
  | { kind: 'code'; text: string; header?: string; truncatedLines: number };

export type PermissionMetaRow = {
  key: string;
  labelKey?: 'workingDirectory' | 'timeout' | 'responseFormat' | 'headers' | 'body';
  label?: string;
  value: string;
  mono?: boolean;
};

export type PermissionPresentation = {
  toolKind: PermissionToolKind;
  toolDisplayName: string;
  toolIcon: IconName;
  summary: string;
  replaceAll: boolean;
  requestLine?: { method: string; url: string };
  codeBlock?: PermissionCodeBlock;
  patterns: string[];
  alwaysRules: string[];
  metaRows: PermissionMetaRow[];
};

const MAX_PREVIEW_LINES = 180;
const MAX_PREVIEW_CHARS = 12_000;

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];

const isScalar = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));

export const permissionScope = (request: Pick<PermissionRequestItem, 'sessionID' | 'id'>) =>
  `${request.sessionID}:${request.id}`;

export function permissionFromRow(row: Row): PermissionRequestItem | null {
  const id = text(row.id);
  const sessionID = text(row.sessionID) || text(row.sessionId);
  if (!id || !sessionID) return null;
  const resources = stringList(row.resources);
  const patterns = resources.length > 0 ? resources : stringList(row.patterns);
  const saved = stringList(row.save);
  const always = saved.length > 0 ? saved : stringList(row.always);
  return {
    id,
    sessionID,
    permission: text(row.action) || text(row.permission),
    patterns,
    always,
    metadata: record(row.metadata),
  };
}

export function getPermissionToolKind(toolName: string): PermissionToolKind {
  const tool = toolName.trim().toLowerCase();
  if (tool === 'bash' || tool === 'shell' || tool === 'cmd' || tool === 'terminal' || tool === 'shell_command') return 'bash';
  if (tool === 'edit' || tool === 'multiedit' || tool === 'str_replace' || tool === 'str_replace_based_edit_tool') return 'edit';
  if (tool === 'write' || tool === 'create' || tool === 'file_write') return 'write';
  if (tool === 'webfetch' || tool === 'fetch' || tool === 'curl' || tool === 'wget') return 'webfetch';
  return 'generic';
}

export function getPermissionToolDisplayName(toolName: string, fallback: string): string {
  const kind = getPermissionToolKind(toolName);
  if (kind !== 'generic') return kind;
  return toolName.trim() || fallback;
}

export function getPermissionToolIconName(toolKind: PermissionToolKind): IconName {
  if (toolKind === 'bash') return 'terminal-box';
  if (toolKind === 'edit') return 'pencil-ai';
  if (toolKind === 'write') return 'file-edit';
  if (toolKind === 'webfetch') return 'global';
  return 'tools';
}

export function stripTrailingColon(label: string): string {
  return label.replace(/[:：]\s*$/, '').trim();
}

export function formatPermissionFieldLabel(key: string): string {
  const leaf = key.split('.').pop() ?? key;
  const normalized = leaf === 'filepath' || leaf === 'file_path'
    ? 'filePath'
    : leaf === 'parentDir' || leaf === 'parent_dir'
      ? 'parentDirectory'
      : leaf;
  const formatted = normalized
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  const prefix = key.includes('.') ? `${key.slice(0, key.lastIndexOf('.'))} · ` : '';
  return prefix + (formatted ? formatted.charAt(0).toUpperCase() + formatted.slice(1) : key);
}

export function parsePermissionDiffLines(diff: string): { lines: PermissionDiffLine[]; truncatedLines: number } {
  const raw = diff.replace(/\r\n/g, '\n').split('\n');
  if (raw.length > 0 && raw[raw.length - 1] === '') raw.pop();
  const clipped = raw.slice(0, MAX_PREVIEW_LINES);
  const lines: PermissionDiffLine[] = clipped.map(line => {
    if (line.startsWith('@@')) return { kind: 'hunk', text: line };
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git ') || line.startsWith('index ')) {
      return { kind: 'meta', text: line };
    }
    if (line.startsWith('+')) return { kind: 'added', text: line };
    if (line.startsWith('-')) return { kind: 'removed', text: line };
    return { kind: 'context', text: line };
  });
  return { lines, truncatedLines: Math.max(0, raw.length - clipped.length) };
}

function clipPreviewText(value: string): { text: string; truncatedLines: number } {
  const normalized = value.replace(/\r\n/g, '\n');
  const rawLines = normalized.split('\n');
  const slicedLines = rawLines.slice(0, MAX_PREVIEW_LINES);
  let joined = slicedLines.join('\n');
  let truncatedLines = Math.max(0, rawLines.length - slicedLines.length);
  if (joined.length > MAX_PREVIEW_CHARS) {
    joined = `${joined.slice(0, MAX_PREVIEW_CHARS)}…`;
    if (truncatedLines === 0) truncatedLines = 1;
  }
  return { text: joined, truncatedLines };
}

function flattenMetadata(value: unknown, path = ''): { key: string; value: string }[] {
  if (value === undefined) return [];
  if (value === null || isScalar(value)) {
    const str = String(value);
    return str.length > 0 ? [{ key: path, value: str }] : [];
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    if (value.every(isScalar)) return [{ key: path, value: value.map(String).join(', ') }];
    return value.flatMap((item, index) => flattenMetadata(item, `${path}[${index}]`));
  }
  return Object.entries(record(value)).flatMap(([k, item]) => flattenMetadata(item, path ? `${path}.${k}` : k));
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function metaString(meta: Row, ...keys: string[]): string {
  for (const key of keys) {
    const value = meta[key];
    if (typeof value === 'string' && value.trim()) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function metaNumber(meta: Row, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = meta[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function formatBodyValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return clipPreviewText(value).text;
  try {
    return clipPreviewText(JSON.stringify(value, null, 2)).text;
  } catch {
    return String(value);
  }
}

export function buildPermissionPresentation(request: PermissionRequestItem, fallbackToolName: string): PermissionPresentation {
  const toolKind = getPermissionToolKind(request.permission);
  const toolDisplayName = getPermissionToolDisplayName(request.permission, fallbackToolName);
  const toolIcon = getPermissionToolIconName(toolKind);
  const meta = request.metadata;
  const alwaysRules = request.always.length > 0 && !sameStringList(request.always, request.patterns) ? request.always : [];
  const consumed = new Set<string>(['always']);

  const extraMetaRows = (): PermissionMetaRow[] => {
    const remaining = Object.fromEntries(Object.entries(meta).filter(([key]) => !consumed.has(key)));
    return flattenMetadata(remaining).map(entry => ({
      key: entry.key,
      label: formatPermissionFieldLabel(entry.key),
      value: entry.value,
      mono: /path|dir|file|url|uri|cmd|command|pattern/i.test(entry.key) || entry.value.startsWith('/'),
    }));
  };

  if (toolKind === 'bash') {
    const command = metaString(meta, 'command', 'cmd', 'script');
    const description = metaString(meta, 'description');
    const workingDir = metaString(meta, 'cwd', 'working_directory', 'directory', 'path');
    const timeout = metaNumber(meta, 'timeout');
    for (const k of ['command', 'cmd', 'script', 'description', 'cwd', 'working_directory', 'directory', 'path', 'timeout']) consumed.add(k);

    const metaRows: PermissionMetaRow[] = [];
    if (workingDir) metaRows.push({ key: 'cwd', labelKey: 'workingDirectory', value: workingDir, mono: true });
    if (timeout !== undefined) metaRows.push({ key: 'timeout', labelKey: 'timeout', value: `${timeout}ms`, mono: true });
    metaRows.push(...extraMetaRows());

    const patterns = command && request.patterns.length === 1 && request.patterns[0]!.trim() === command.trim()
      ? []
      : request.patterns;

    return {
      toolKind,
      toolDisplayName,
      toolIcon,
      summary: description,
      replaceAll: false,
      codeBlock: command ? { kind: 'command', text: clipPreviewText(command).text } : undefined,
      patterns,
      alwaysRules,
      metaRows,
    };
  }

  if (toolKind === 'edit') {
    const filePath = metaString(meta, 'path', 'file_path', 'filename', 'filePath');
    const changes = metaString(meta, 'changes', 'diff');
    const replaceAll = Boolean(meta.replace_all || meta.replaceAll);
    const description = metaString(meta, 'description');
    for (const k of ['path', 'file_path', 'filename', 'filePath', 'changes', 'diff', 'replace_all', 'replaceAll', 'description']) consumed.add(k);

    const diffParsed = changes ? parsePermissionDiffLines(changes) : null;
    const patterns = filePath && request.patterns.length === 1 && request.patterns[0] === filePath
      ? []
      : request.patterns;

    return {
      toolKind,
      toolDisplayName,
      toolIcon,
      summary: description,
      replaceAll,
      codeBlock: diffParsed ? { kind: 'diff', lines: diffParsed.lines, header: filePath || undefined, truncatedLines: diffParsed.truncatedLines } : undefined,
      patterns: !diffParsed && filePath && patterns.length === 0 ? [filePath] : patterns,
      alwaysRules,
      metaRows: extraMetaRows(),
    };
  }

  if (toolKind === 'write') {
    const filePath = metaString(meta, 'path', 'file_path', 'filename', 'filePath');
    const content = metaString(meta, 'content', 'text', 'data');
    const description = metaString(meta, 'description');
    for (const k of ['path', 'file_path', 'filename', 'filePath', 'content', 'text', 'data', 'description']) consumed.add(k);

    const clipped = content ? clipPreviewText(content) : null;
    const patterns = filePath && request.patterns.length === 1 && request.patterns[0] === filePath
      ? []
      : request.patterns;

    return {
      toolKind,
      toolDisplayName,
      toolIcon,
      summary: description,
      replaceAll: false,
      codeBlock: clipped ? { kind: 'code', text: clipped.text, header: filePath || undefined, truncatedLines: clipped.truncatedLines } : undefined,
      patterns: !clipped && filePath && patterns.length === 0 ? [filePath] : patterns,
      alwaysRules,
      metaRows: extraMetaRows(),
    };
  }

  if (toolKind === 'webfetch') {
    const url = metaString(meta, 'url', 'uri', 'endpoint');
    const method = (metaString(meta, 'method') || 'GET').toUpperCase();
    const description = metaString(meta, 'description');
    const timeout = metaNumber(meta, 'timeout');
    const format = metaString(meta, 'format', 'responseType');
    const headersRaw = meta.headers && typeof meta.headers === 'object' && !Array.isArray(meta.headers) ? record(meta.headers) : undefined;
    const bodyRaw = meta.body ?? meta.data ?? meta.payload;
    for (const k of ['url', 'uri', 'endpoint', 'method', 'description', 'timeout', 'format', 'responseType', 'headers', 'body', 'data', 'payload']) consumed.add(k);

    const metaRows: PermissionMetaRow[] = [];
    if (headersRaw && Object.keys(headersRaw).length > 0) {
      const headerText = Object.entries(headersRaw).map(([k, v]) => `${k}: ${String(v)}`).join('\n');
      metaRows.push({ key: 'headers', labelKey: 'headers', value: clipPreviewText(headerText).text, mono: true });
    }
    const bodyText = formatBodyValue(bodyRaw);
    if (bodyText) metaRows.push({ key: 'body', labelKey: 'body', value: bodyText, mono: true });
    if (timeout !== undefined) metaRows.push({ key: 'timeout', labelKey: 'timeout', value: `${timeout}ms`, mono: true });
    if (format) metaRows.push({ key: 'format', labelKey: 'responseFormat', value: format });
    metaRows.push(...extraMetaRows());

    const patterns = url && request.patterns.length === 1 && request.patterns[0] === url
      ? []
      : request.patterns;

    return {
      toolKind,
      toolDisplayName,
      toolIcon,
      summary: description,
      replaceAll: false,
      requestLine: url ? { method, url } : undefined,
      patterns,
      alwaysRules,
      metaRows,
    };
  }

  const description = metaString(meta, 'description');
  if (description) consumed.add('description');

  return {
    toolKind,
    toolDisplayName,
    toolIcon,
    summary: description,
    replaceAll: false,
    patterns: request.patterns,
    alwaysRules,
    metaRows: extraMetaRows(),
  };
}

export const isPermissionRequestNotFound = (error: unknown): boolean =>
  record(error).status === 404 ||
  /Permission(?:\.)?NotFoundError|Permission request not found/i.test(
    error instanceof Error ? error.message : typeof error === 'string' ? error : '',
  );
