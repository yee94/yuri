import { randomUUID } from 'node:crypto';
import { pluginFileEntry } from '../../../plugins/opencode-migration.ts';
import fs from 'node:fs';
import path from 'node:path';
import { parse, type ParseError } from 'jsonc-parser';
import { editConfig } from '../../../plugins/config-files.ts';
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

export function serializeCleanDocument(doc: YuriSharedConfigDocument, previous: Record<string, unknown> = {}): Record<string, unknown> {
  const prior = validateSharedDocument(previous);
  const list = (plugins: YuriSharedConfigDocument['plugins'], ordered = {}) => {
    const ids = new Set([...Object.keys(ordered), ...Object.keys(plugins)]);
    return [...ids].filter(id => Object.hasOwn(plugins, id)).map(id => pluginFileEntry(plugins[id]!, id));
  };
  const clean = { ...previous };
  for (const key of ['providers', 'agents', 'skills', 'commands', 'mcp', 'preferences'] as const) {
    if (Object.keys(doc[key]).length || previous[key] !== undefined) clean[key] = doc[key];
  }
  clean.plugins = list(doc.plugins, prior.ok ? prior.document.plugins : {});
  delete clean.projects;
  if (doc.projects && Object.keys(doc.projects).length > 0) {
    clean.projects = Object.fromEntries(Object.entries(doc.projects).map(([id, project]) => [id,
      project.plugins ? { ...project, plugins: list(project.plugins, prior.ok ? prior.document.projects?.[id]?.plugins : {}) } : project,
    ]));
  }
  return JSON.parse(JSON.stringify(clean)) as Record<string, unknown>;
}

export function writeYuriJsoncAtomic(filePath: string, doc: YuriSharedConfigDocument): { digest: string; changed: boolean } {
  const existing = readTextOrNull(filePath) ?? '';
  const parsed = parseJsoncObject(existing);
  const desired = serializeCleanDocument(doc, parsed.ok ? parsed.value : {});
  const content = editConfig(existing, desired, filePath);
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
