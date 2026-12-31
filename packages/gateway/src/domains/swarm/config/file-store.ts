import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  modify,
  parse,
  parseTree,
  type ParseError,
} from 'jsonc-parser';
import { isPlainObject, sha256Hex, validateSharedDocument } from './schema.ts';
import type { ConfigValidationError, YuriSharedConfigDocument } from './types.ts';

export interface ParsedYuriFile {
  readonly ok: true;
  readonly exists: boolean;
  readonly rawText: string;
  readonly digest: string;
  readonly document: YuriSharedConfigDocument;
}

export interface FailedYuriFile {
  readonly ok: false;
  readonly rawText: string;
  readonly digest: string;
  readonly error: ConfigValidationError;
}

export type ReadYuriFileResult = ParsedYuriFile | FailedYuriFile;

export interface PersistedFileMeta {
  readonly lastWrittenDigest: string | null;
  readonly lastAppliedRevision: string;
  readonly pendingRebuild: boolean;
  readonly updatedAt: number;
}

function readTextOrNull(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function parseJsoncObject(content: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: ConfigValidationError } {
  const errors: ParseError[] = [];
  const stripped = content.replace(/^\uFEFF/, '');
  const value: unknown = parse(stripped, errors, {
    allowTrailingComma: true,
    allowEmptyContent: true,
  });
  if (errors.length > 0 || (value !== undefined && !isPlainObject(value))) {
    return {
      ok: false,
      error: {
        field: '$',
        code: 'INVALID_JSONC',
        message: 'yuri.jsonc contains invalid JSONC syntax',
      },
    };
  }
  return { ok: true, value: (value as Record<string, unknown> | undefined) ?? {} };
}

export function parseYuriJsoncText(rawText: string): ReadYuriFileResult {
  const digest = sha256Hex(rawText);
  const parsed = parseJsoncObject(rawText);
  if (!parsed.ok) {
    return { ok: false, rawText, digest, error: parsed.error };
  }
  const validated = validateSharedDocument(parsed.value);
  if (!validated.ok) {
    return { ok: false, rawText, digest, error: validated.error };
  }
  return {
    ok: true,
    exists: true,
    rawText,
    digest,
    document: validated.document,
  };
}

export function writeRawTextAtomic(filePath: string, content: string): { digest: string; changed: boolean } {
  const existing = readTextOrNull(filePath);
  const nextDigest = sha256Hex(content);
  if (existing !== null && sha256Hex(existing) === nextDigest) {
    return { digest: nextDigest, changed: false };
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
  return { digest: nextDigest, changed: true };
}

export function readYuriJsoncFile(filePath: string): ReadYuriFileResult {
  let rawText: string | null;
  try {
    rawText = readTextOrNull(filePath);
  } catch {
    return {
      ok: false,
      rawText: '',
      digest: '',
      error: {
        field: '$',
        code: 'FILE_UNREADABLE',
        message: 'yuri.jsonc is unreadable on disk',
      },
    };
  }
  if (rawText === null) {
    const empty = {
      version: 1 as const,
      providers: {},
      plugins: {},
      agents: {},
      skills: {},
      commands: {},
      mcp: {},
      preferences: {},
    };
    return {
      ok: true,
      exists: false,
      rawText: '',
      digest: sha256Hex(''),
      document: empty,
    };
  }
  const digest = sha256Hex(rawText);
  const parsed = parseJsoncObject(rawText);
  if (!parsed.ok) {
    return { ok: false, rawText, digest, error: parsed.error };
  }
  const validated = validateSharedDocument(parsed.value);
  if (!validated.ok) {
    return { ok: false, rawText, digest, error: validated.error };
  }
  return {
    ok: true,
    exists: true,
    rawText,
    digest,
    document: validated.document,
  };
}

function removalEdits(text: string, propertyPath: string[]) {
  const root = parseTree(text);
  const node = root ? findNodeAtLocation(root, propertyPath)?.parent : undefined;
  const parent = node?.parent;
  if (!node || parent?.type !== 'object' || !parent.children) {
    throw new Error('Cannot locate configuration property');
  }
  const siblings = parent.children;
  const index = siblings.indexOf(node);
  const end = node.offset + node.length;
  const scanner = createScanner(text, true);
  const comma = (start: number, stop: number) => {
    scanner.setPosition(start);
    scanner.scan();
    const offset = scanner.getTokenOffset();
    return text[offset] === ',' && offset < stop ? offset : -1;
  };
  let separator = comma(end, siblings[index + 1]?.offset ?? parent.offset + parent.length - 1);
  if (separator < 0) {
    const previous = siblings[index - 1];
    separator = comma(previous ? previous.offset + previous.length : parent.offset + 1, node.offset);
  }
  return [
    { offset: node.offset, length: node.length, content: '' },
    ...(separator < 0 ? [] : [{ offset: separator, length: 1, content: '' }]),
  ];
}

function editJsoncPreservingComments(existing: string, desired: Record<string, unknown>): string {
  const parsed = parseJsoncObject(existing);
  if (!parsed.ok || !existing.trim() || !parseTree(existing.replace(/^\uFEFF/, ''))) {
    return `${JSON.stringify(desired, null, 2)}\n`;
  }
  const bom = existing.startsWith('\uFEFF') ? '\uFEFF' : '';
  let text = existing.slice(bom.length);
  const indentation = text.match(/\n([\t ]+)"/)?.[1] ?? '  ';
  const formattingOptions = {
    insertSpaces: !indentation.includes('\t'),
    tabSize: indentation.length,
    eol: text.includes('\r\n') ? '\r\n' : '\n',
  };
  const visit = (before: unknown, after: unknown, keys: string[]) => {
    if (isDeepStrictEqual(before, after)) return;
    if (isPlainObject(before) && isPlainObject(after)) {
      for (const key of Object.keys(before)) {
        if (!Object.hasOwn(after, key)) {
          text = applyEdits(text, removalEdits(text, [...keys, key]));
        }
      }
      for (const key of Object.keys(after)) {
        visit(before[key], after[key], [...keys, key]);
      }
    } else {
      text = applyEdits(text, modify(text, keys, after, { formattingOptions }));
    }
  };
  visit(parsed.value, desired, []);
  const roundTripped = parseJsoncObject(text);
  if (!roundTripped.ok || !isDeepStrictEqual(roundTripped.value, desired)) {
    throw new Error('JSONC comment-preserving edit failed round-trip verification');
  }
  return bom + text;
}

export function serializeCleanDocument(doc: YuriSharedConfigDocument): Record<string, unknown> {
  const clean: Record<string, unknown> = {
    version: 1,
    providers: doc.providers,
    plugins: doc.plugins,
  };
  if (Object.keys(doc.agents).length > 0) clean.agents = doc.agents;
  if (Object.keys(doc.skills).length > 0) clean.skills = doc.skills;
  if (Object.keys(doc.commands).length > 0) clean.commands = doc.commands;
  if (Object.keys(doc.mcp).length > 0) clean.mcp = doc.mcp;
  if (Object.keys(doc.preferences).length > 0) clean.preferences = doc.preferences;
  if (doc.projects && Object.keys(doc.projects).length > 0) clean.projects = doc.projects;
  return JSON.parse(JSON.stringify(clean)) as Record<string, unknown>;
}

export function writeYuriJsoncAtomic(filePath: string, doc: YuriSharedConfigDocument): { digest: string; changed: boolean } {
  const desired = serializeCleanDocument(doc);
  const existing = readTextOrNull(filePath) ?? '';
  const content = editJsoncPreservingComments(existing, desired);
  const nextDigest = sha256Hex(content);
  if (existing && sha256Hex(existing) === nextDigest) {
    return { digest: nextDigest, changed: false };
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
  return { digest: nextDigest, changed: true };
}

export function readPersistedMeta(metaPath: string): PersistedFileMeta {
  const raw = readTextOrNull(metaPath);
  if (!raw) {
    return { lastWrittenDigest: null, lastAppliedRevision: '0', pendingRebuild: false, updatedAt: 0 };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedFileMeta>;
    return {
      lastWrittenDigest: typeof parsed.lastWrittenDigest === 'string' ? parsed.lastWrittenDigest : null,
      lastAppliedRevision: typeof parsed.lastAppliedRevision === 'string' ? parsed.lastAppliedRevision : '0',
      pendingRebuild: Boolean(parsed.pendingRebuild),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
    };
  } catch {
    return { lastWrittenDigest: null, lastAppliedRevision: '0', pendingRebuild: false, updatedAt: 0 };
  }
}

export function writePersistedMeta(metaPath: string, meta: PersistedFileMeta): void {
  fs.mkdirSync(path.dirname(metaPath), { recursive: true, mode: 0o700 });
  const tempPath = `${metaPath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(meta, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(tempPath, metaPath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}
