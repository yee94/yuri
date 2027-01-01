import fsp from 'node:fs/promises';
import path from 'node:path';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import { mapValues } from 'radashi';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { fail, isRecord, text, type Body } from '../workspace/http.ts';
import { writeFileAtomic } from './settings-store.ts';

export type Scope = 'user' | 'project';

const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

export const isEntityName = (value: unknown): value is string => {
  const name = text(value);
  return NAME.test(name) && !['__proto__', 'constructor', 'prototype'].includes(name);
};

export const entityName = (value: unknown): string => {
  const name = text(value);
  if (!isEntityName(name)) {
    throw fail(400, 'validation_error', 'Invalid name');
  }
  return name;
};

const exists = async (filePath: string) => Boolean(await fsp.stat(filePath).catch(() => null));

export async function configFile(base: string): Promise<string> {
  for (const name of ['opencode.jsonc', 'opencode.json', 'config.json']) {
    if (await exists(path.join(base, name))) return path.join(base, name);
  }
  return path.join(base, 'opencode.json');
}

export async function readJsonc(filePath: string): Promise<Body> {
  const raw = await fsp.readFile(filePath, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  if (!raw.trim()) return {};
  const errors: ParseError[] = [];
  const parsed: unknown = parse(raw, errors, { allowTrailingComma: true });
  // A malformed file must never be rewritten from a partial parse.
  if (errors.length || !isRecord(parsed)) throw fail(500, 'config_malformed', `${path.basename(filePath)} is malformed`);
  return parsed;
}

/** Comment-preserving single-value edit. `undefined` removes the key. */
export async function writeJsonc(filePath: string, keys: string[], value: unknown): Promise<void> {
  await readJsonc(filePath);
  const raw = await fsp.readFile(filePath, 'utf8').catch(() => '');
  const source = raw.trim() ? raw : path.basename(filePath) === 'yuri.jsonc' ? '{\n  "version": 1\n}\n' : '{\n  "$schema": "https://opencode.ai/config.json"\n}\n';
  const edits = modify(source, keys, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } });
  await writeFileAtomic(filePath, applyEdits(source, edits));
}

export interface ConfigRoots {
  readonly user: string;
  readonly userJson?: string;
  readonly project: string | null;
}

const scopedFile = (roots: ConfigRoots, base: string) =>
  base === roots.user && roots.userJson ? roots.userJson : configFile(base);

export const projectConfigDir = (directory: string) => path.join(directory, '.opencode');

const scopes = (roots: ConfigRoots): Array<{ scope: Scope; markdownBase: string; jsonBases: string[] }> => [
  ...(roots.project
    ? [{ scope: 'project' as const, markdownBase: projectConfigDir(roots.project), jsonBases: [projectConfigDir(roots.project), roots.project] }]
    : []),
  { scope: 'user' as const, markdownBase: roots.user, jsonBases: [roots.user] },
];

function readFrontmatter(raw: string): { fields: Body; content: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { fields: {}, content: raw };
  const fields: unknown = parseYaml(match[1]!);
  return { fields: isRecord(fields) ? fields : {}, content: match[2]! };
}

const writeMarkdown = (filePath: string, fields: Body, content: string) =>
  writeFileAtomic(filePath, `${Object.keys(fields).length ? `---\n${stringifyYaml(fields)}---\n` : ''}${content}`);

export interface MarkdownKind {
  /** Directory name and legacy singular alias. */
  readonly directory: 'agents' | 'commands';
  readonly legacy: 'agent' | 'command';
  /** Frontmatter-less body field: agent `system`/`prompt`, command `template`. */
  readonly bodyKeys: readonly string[];
}

export const AGENTS: MarkdownKind = { directory: 'agents', legacy: 'agent', bodyKeys: ['system', 'prompt'] };
export const COMMANDS: MarkdownKind = { directory: 'commands', legacy: 'command', bodyKeys: ['template'] };

async function locate(kind: MarkdownKind, name: string, roots: ConfigRoots) {
  let markdown: { path: string; scope: Scope } | null = null;
  let entry: { path: string; scope: Scope; key: string; value: Body } | null = null;
  for (const candidate of scopes(roots)) {
    for (const folder of [kind.directory, kind.legacy]) {
      const file = path.join(candidate.markdownBase, folder, `${name}.md`);
      if (!markdown && (await exists(file))) markdown = { path: file, scope: candidate.scope };
    }
    for (const base of candidate.jsonBases) {
      const file = await scopedFile(roots, base);
      const config = await readJsonc(file);
      for (const key of [kind.directory, kind.legacy]) {
        const value = (config[key] as Body | undefined)?.[name];
        if (!entry && isRecord(value)) entry = { path: file, scope: candidate.scope, key, value };
      }
    }
  }
  return { markdown, entry };
}

export async function describeEntity(kind: MarkdownKind, name: string, roots: ConfigRoots) {
  const { markdown, entry } = await locate(kind, name, roots);
  const document = markdown ? readFrontmatter(await fsp.readFile(markdown.path, 'utf8')) : null;
  return {
    name,
    scope: markdown?.scope ?? entry?.scope ?? null,
    isBuiltIn: !markdown && !entry,
    sources: {
      md: {
        exists: Boolean(markdown),
        path: markdown?.path ?? null,
        scope: markdown?.scope ?? null,
        fields: document ? [...Object.keys(document.fields), ...(document.content.trim() ? [kind.bodyKeys[0]!] : [])] : [],
      },
      json: { exists: Boolean(entry), path: entry?.path ?? null, scope: entry?.scope ?? null, fields: Object.keys(entry?.value ?? {}) },
    },
  };
}

export async function entityConfig(kind: MarkdownKind, name: string, roots: ConfigRoots) {
  const { markdown, entry } = await locate(kind, name, roots);
  if (markdown) {
    const document = readFrontmatter(await fsp.readFile(markdown.path, 'utf8'));
    return {
      source: 'md',
      scope: markdown.scope,
      config: { ...entry?.value, ...document.fields, ...(document.content.trim() ? { [kind.bodyKeys[0]!]: document.content.trim() } : {}) },
    };
  }
  return { source: entry ? 'json' : 'none', scope: entry?.scope ?? null, config: entry?.value ?? {} };
}

const splitBody = (kind: MarkdownKind, input: Body) => {
  const fields = { ...input };
  let content: string | undefined;
  for (const key of kind.bodyKeys) {
    if (typeof fields[key] === 'string') content = fields[key] as string;
    else if (fields[key] === null) content ??= '';
    delete fields[key];
  }
  // `provider/model#variant` is the complete selection; a stale legacy `variant` would be re-joined onto it.
  if (Object.hasOwn(fields, 'model') && !Object.hasOwn(fields, 'variant')) fields.variant = null;
  return { fields, content };
};

export async function createEntity(kind: MarkdownKind, name: string, input: Body, roots: ConfigRoots, scope: Scope) {
  const found = await locate(kind, name, roots);
  if (found.markdown || found.entry) throw fail(409, 'already_exists', `${name} already exists`);
  if (scope === 'project' && !roots.project) throw fail(400, 'validation_error', 'directory is required for project scope');
  const base = scope === 'project' ? projectConfigDir(roots.project!) : roots.user;
  const { fields, content } = splitBody(kind, input);
  const stored = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null && value !== undefined));
  await writeMarkdown(path.join(base, kind.directory, `${name}.md`), stored, content ?? '');
}

export async function updateEntity(kind: MarkdownKind, name: string, updates: Body, roots: ConfigRoots) {
  const { markdown, entry } = await locate(kind, name, roots);
  const { fields, content } = splitBody(kind, updates);
  // Earlier saves persisted the request envelope verbatim; drop it so OpenCode reads the entity again.
  const envelope = (stored: Body | undefined) => Object.fromEntries(['native', 'scope'].filter((key) => stored && Object.hasOwn(stored, key)).map((key) => [key, null]));
  if (markdown) {
    const document = readFrontmatter(await fsp.readFile(markdown.path, 'utf8'));
    Object.assign(fields, envelope(document.fields));
    const next = { ...document.fields };
    for (const [key, value] of Object.entries(fields)) {
      if (value === null) delete next[key];
      else next[key] = value;
    }
    await writeMarkdown(markdown.path, next, content ?? document.content);
    return;
  }
  // Built-ins get a JSON override in the user config rather than a shadow markdown file.
  const target = entry?.path ?? (await scopedFile(roots, roots.user));
  const key = entry?.key ?? kind.directory;
  for (const [field, value] of Object.entries({ ...envelope(entry?.value), ...fields, ...(content !== undefined ? { [kind.bodyKeys[0]!]: content || null } : {}) })) {
    await writeJsonc(target, [key, name, field], value === null ? undefined : value);
  }
}

export async function deleteEntity(kind: MarkdownKind, name: string, roots: ConfigRoots) {
  const { markdown, entry } = await locate(kind, name, roots);
  if (!markdown && !entry) throw fail(404, 'not_found', `${name} not found`);
  if (markdown) await fsp.rm(markdown.path);
  if (entry) await writeJsonc(entry.path, [entry.key, name], undefined);
}

// ---- MCP ----

/** Credentials stay on the host: reads mask them, writes of the mask keep the stored value. */
const MASK = '••••••••';
const SECRET_MAPS = ['environment', 'headers'];

const maskMcp = (value: Body): Body => {
  const result = { ...value };
  for (const key of SECRET_MAPS) {
    if (isRecord(result[key])) result[key] = Object.fromEntries(Object.keys(result[key] as Body).map((name) => [name, MASK]));
  }
  if (isRecord(result.oauth) && 'clientSecret' in result.oauth) result.oauth = { ...result.oauth, clientSecret: MASK };
  return result;
};

const restoreMasked = (next: Body, stored: Body): Body =>
  mapValues(next, (value, key) =>
    value === MASK ? stored[key] : isRecord(value) ? restoreMasked(value, isRecord(stored[key]) ? (stored[key] as Body) : {}) : value,
  ) as Body;

async function mcpEntries(roots: ConfigRoots) {
  const entries = new Map<string, { path: string; keys: string[]; scope: Scope; value: Body }>();
  for (const candidate of scopes(roots)) {
    for (const base of candidate.jsonBases) {
      const file = await scopedFile(roots, base);
      const mcp = (await readJsonc(file)).mcp;
      if (!isRecord(mcp)) continue;
      const nested = isRecord(mcp.servers);
      for (const [name, value] of Object.entries(nested ? (mcp.servers as Body) : mcp)) {
        if (!entries.has(name) && isRecord(value)) {
          entries.set(name, { path: file, keys: nested ? ['mcp', 'servers', name] : ['mcp', name], scope: candidate.scope, value });
        }
      }
    }
  }
  return entries;
}

export async function listMcp(roots: ConfigRoots) {
  return [...(await mcpEntries(roots))].map(([name, entry]) => ({ ...maskMcp(entry.value), name, scope: entry.scope }));
}

export async function getMcp(name: string, roots: ConfigRoots) {
  const entry = (await mcpEntries(roots)).get(name);
  if (!entry) throw fail(404, 'not_found', `MCP server "${name}" not found`);
  return { ...maskMcp(entry.value), name, scope: entry.scope };
}

export async function saveMcp(name: string, input: Body, roots: ConfigRoots, mode: 'create' | 'update') {
  const entry = (await mcpEntries(roots)).get(name);
  if (mode === 'create' && entry) throw fail(409, 'already_exists', `MCP server "${name}" already exists`);
  if (mode === 'update' && !entry) throw fail(404, 'not_found', `MCP server "${name}" not found`);
  const { scope, name: _name, ...fields } = input;
  const value = restoreMasked({ ...entry?.value, ...fields }, entry?.value ?? {});
  if (entry) {
    await writeJsonc(entry.path, entry.keys, value);
    return;
  }
  const base = scope === 'project' && roots.project ? projectConfigDir(roots.project) : roots.user;
  const file = await scopedFile(roots, base);
  const mcp = (await readJsonc(file)).mcp;
  await writeJsonc(file, isRecord(mcp) && isRecord(mcp.servers) ? ['mcp', 'servers', name] : ['mcp', name], value);
}

export async function deleteMcp(name: string, roots: ConfigRoots) {
  const entry = (await mcpEntries(roots)).get(name);
  if (!entry) throw fail(404, 'not_found', `MCP server "${name}" not found`);
  await writeJsonc(entry.path, entry.keys, undefined);
}

// ---- Skills ----

const skillBases = (roots: ConfigRoots, home: string) => [
  ...(roots.project
    ? ['.opencode', '.agents', '.claude'].map((folder) => ({ scope: 'project' as Scope, path: path.join(roots.project!, folder, 'skills') }))
    : []),
  { scope: 'user' as Scope, path: path.join(roots.user, 'skills') },
  ...['.agents', '.claude'].map((folder) => ({ scope: 'user' as Scope, path: path.join(home, folder, 'skills') })),
];

export async function listSkills(roots: ConfigRoots, home: string) {
  const skills = new Map<string, { name: string; description: string; scope: Scope; path: string }>();
  for (const base of skillBases(roots, home)) {
    for (const entry of await fsp.readdir(base.path, { withFileTypes: true }).catch(() => [])) {
      const file = path.join(base.path, entry.name, 'SKILL.md');
      const raw = await fsp.readFile(file, 'utf8').catch(() => null);
      if (raw === null || skills.has(entry.name)) continue;
      let description = '';
      try {
        description = text(readFrontmatter(raw).fields.description);
      } catch {
        // One malformed skill stays listed without hiding the others.
      }
      skills.set(entry.name, { name: entry.name, description, scope: base.scope, path: file });
    }
  }
  return [...skills.values()];
}

async function walk(root: string, relative = ''): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await fsp.readdir(path.join(root, relative), { withFileTypes: true })) {
    const child = path.posix.join(relative, entry.name);
    if (entry.isDirectory() && child.split('/').length < 6) result.push(...(await walk(root, child)));
    else if (entry.isFile() && result.length < 500) result.push(child);
  }
  return result;
}

export async function getSkill(name: string, roots: ConfigRoots, home: string) {
  const skill = (await listSkills(roots, home)).find((entry) => entry.name === name);
  if (!skill) throw fail(404, 'not_found', `Skill "${name}" not found`);
  const document = readFrontmatter(await fsp.readFile(skill.path, 'utf8'));
  const directory = path.dirname(skill.path);
  return {
    ...skill,
    sources: {
      md: {
        exists: true,
        path: skill.path,
        dir: directory,
        fields: Object.keys(document.fields),
        scope: skill.scope,
        name: text(document.fields.name) || skill.name,
        description: text(document.fields.description) || skill.description,
        instructions: document.content,
        supportingFiles: (await walk(directory))
          .filter((file) => file !== 'SKILL.md')
          .map((file) => ({ path: file, name: path.basename(file) })),
      },
    },
    config: { ...document.fields, instructions: document.content },
  };
}

export async function skillFile(name: string, relative: string, roots: ConfigRoots, home: string) {
  const skill = await getSkill(name, roots, home);
  const root = await fsp.realpath(skill.sources.md.dir);
  if (!relative || relative.split(/[\\/]/).some((segment) => segment === '..' || segment === '') || path.isAbsolute(relative)) {
    throw fail(400, 'validation_error', 'Invalid file path');
  }
  const target = path.join(root, relative);
  // Refuse any symlinked component that leaves the skill directory.
  let probe = target;
  while (probe !== root) {
    const real = await fsp.realpath(probe).catch(() => null);
    if (real && real !== root && !real.startsWith(`${root}${path.sep}`)) throw fail(403, 'access_denied', 'Access denied');
    probe = path.dirname(probe);
  }
  return target;
}

export async function saveSkill(name: string, input: Body, roots: ConfigRoots, home: string, mode: 'create' | 'update') {
  const current = (await listSkills(roots, home)).find((entry) => entry.name === name);
  if (mode === 'create' && current) throw fail(409, 'already_exists', `Skill "${name}" already exists`);
  if (mode === 'update' && !current) throw fail(404, 'not_found', `Skill "${name}" not found`);
  const { instructions, scope, supportingFiles, name: _name, ...fields } = input;
  const base = scope === 'project' && roots.project ? projectConfigDir(roots.project) : roots.user;
  const file = current?.path ?? path.join(base, 'skills', name, 'SKILL.md');
  const document = current ? readFrontmatter(await fsp.readFile(file, 'utf8')) : { fields: {}, content: '' };
  await writeMarkdown(file, { ...document.fields, ...fields, name }, typeof instructions === 'string' ? instructions : document.content);
  for (const extra of Array.isArray(supportingFiles) ? supportingFiles.filter(isRecord) : []) {
    await writeFileAtomic(await skillFile(name, text(extra.path), roots, home), String(extra.content ?? ''));
  }
}

export async function deleteSkill(name: string, roots: ConfigRoots, home: string) {
  const skill = (await listSkills(roots, home)).find((entry) => entry.name === name);
  if (!skill) throw fail(404, 'not_found', `Skill "${name}" not found`);
  await fsp.rm(path.dirname(skill.path), { recursive: true, force: true });
}
