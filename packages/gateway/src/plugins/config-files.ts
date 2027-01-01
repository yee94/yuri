// Port of the legacy `opencode/config-files.js` layering and comment-preserving writer.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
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

export type ConfigObject = Record<string, unknown>;

export interface ConfigLayer {
  readonly path: string;
  readonly scope: 'user' | 'custom' | 'project';
  readonly config: ConfigObject;
  readonly origin?: 'native' | 'yuri';
  readonly readonly?: boolean;
}

export interface ConfigLocations {
  readonly configDir: string;
  readonly customPath: string | null;
  /** When set, Yuri config writes target `<yuriWorkspaceDir>/yuri.jsonc` instead of native `opencode.jsonc`. */
  readonly yuriWorkspaceDir?: string;
  /** Explicitly isolate native OpenCode configs as read-only sources. */
  readonly isolateNative?: boolean;
}

export const defaultConfigLocations = (): ConfigLocations => ({
  configDir: process.env.OPENCODE_CONFIG_DIR
    ? path.resolve(process.env.OPENCODE_CONFIG_DIR)
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'opencode'),
  customPath: process.env.OPENCODE_CONFIG ? path.resolve(process.env.OPENCODE_CONFIG) : null,
});

export const isPlainObject = (value: unknown): value is ConfigObject =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function parseConfigObject(content: string, filePath: string): ConfigObject {
  const errors: ParseError[] = [];
  const value: unknown = parse(content.replace(/^\uFEFF/, ''), errors, {
    allowTrailingComma: true,
    allowEmptyContent: true,
  });
  if (errors.length || (value !== undefined && !isPlainObject(value))) {
    throw Object.assign(new Error(`Invalid JSONC configuration: ${filePath}`), { code: 'INVALID_JSONC' });
  }
  return (value as ConfigObject | undefined) ?? {};
}

function readText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function readConfigFile(filePath: string | null): ConfigObject {
  if (!filePath) return {};
  const text = readText(filePath);
  return text === null ? {} : parseConfigObject(text, filePath);
}

const NAMES = ['opencode.json', 'opencode.jsonc'];
const NATIVE_FILE_NAMES = new Set([...NAMES, 'config.json']);

export const yuriConfigFilePath = (yuriWorkspaceDir: string): string =>
  path.join(path.resolve(yuriWorkspaceDir), 'yuri.jsonc');

export function readNativeConfigLayers(locations: ConfigLocations, workingDirectory: string | null) {
  const layers = readConfigLayers(locations, workingDirectory);
  return {
    ...layers,
    documents: layers.documents.map((layer) => ({ ...layer, origin: 'native' as const, readonly: true as const })),
    projectLayers: layers.projectLayers.map((layer) => ({ ...layer, origin: 'native' as const, readonly: true as const })),
  };
}

export function readYuriWorkspaceLayers(yuriWorkspaceDir: string) {
  const targetPath = yuriConfigFilePath(yuriWorkspaceDir);
  const text = readText(targetPath);
  const documents: ConfigLayer[] =
    text === null
      ? []
      : [{ path: targetPath, scope: 'user', config: parseConfigObject(text, targetPath), origin: 'yuri', readonly: false }];
  return {
    documents,
    projectLayers: [] as ConfigLayer[],
    paths: { userPath: targetPath, customPath: null as string | null },
  };
}

export function readConfigLayers(locations: ConfigLocations, workingDirectory: string | null) {
  const { configDir, customPath } = locations;
  const userPaths = NAMES.map((name) => path.join(configDir, name));
  const ancestors: string[] = [];
  if (workingDirectory && path.resolve(workingDirectory) !== path.resolve(configDir)) {
    let current = path.resolve(workingDirectory);
    while (true) {
      ancestors.unshift(current);
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  const projectPaths = [
    ...ancestors.flatMap((dir) => NAMES.map((name) => path.join(dir, name))),
    ...ancestors.flatMap((dir) => NAMES.map((name) => path.join(dir, '.opencode', name))),
  ].filter((filePath) => !userPaths.includes(filePath));
  const load = (paths: string[], scope: ConfigLayer['scope']): ConfigLayer[] =>
    paths.flatMap((filePath) => {
      const text = readText(filePath);
      return text === null ? [] : [{ path: filePath, scope, config: parseConfigObject(text, filePath) }];
    });
  const userLayers = load(userPaths, 'user');
  const projectLayers = load(projectPaths, 'project');
  const documents: ConfigLayer[] = [
    ...userLayers,
    ...(customPath ? [{ path: customPath, scope: 'custom' as const, config: readConfigFile(customPath) }] : []),
    ...projectLayers,
  ];
  return {
    documents,
    projectLayers,
    paths: { userPath: userLayers.at(-1)?.path ?? path.join(configDir, 'opencode.jsonc'), customPath },
  };
}

function removalEdits(text: string, propertyPath: (string | number)[]) {
  const item = findNodeAtLocation(parseTree(text)!, propertyPath);
  const node = item?.parent?.type === 'array' ? item : item?.parent;
  const parent = node?.parent;
  if (!node || !parent || (parent.type !== 'object' && parent.type !== 'array')) throw new Error('Cannot locate configuration property');
  const siblings = parent.children!;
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

export function editConfig(existing: string, desired: ConfigObject, filePath: string): string {
  const current = parseConfigObject(existing, filePath);
  const bom = existing.startsWith('\uFEFF') ? '\uFEFF' : '';
  let text = existing.slice(bom.length);
  if (!parseTree(text)) {
    return `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${JSON.stringify(desired, null, 2)}\n`;
  }
  const indentation = text.match(/\n([\t ]+)"/)?.[1] ?? '  ';
  const formattingOptions = {
    insertSpaces: !indentation.includes('\t'),
    tabSize: indentation.length,
    eol: text.includes('\r\n') ? '\r\n' : '\n',
  };
  const visit = (before: unknown, after: unknown, keys: (string | number)[]) => {
    if (isDeepStrictEqual(before, after)) return;
    if (Array.isArray(before) && Array.isArray(after) && keys.at(-1) === 'plugins') {
      // Edit the affected nodes only. Replacing the array would erase inline JSONC comments.
      let index = 0;
      for (let i = 0; i < before.length; i++) {
        if (index === after.length || (before.length - i > after.length - index &&
            !isDeepStrictEqual(before[i], after[index]) && before.slice(i + 1).some(v => isDeepStrictEqual(v, after[index])))) {
          text = applyEdits(text, removalEdits(text, [...keys, index]));
        } else {
          visit(before[i], after[index], [...keys, index]);
          index++;
        }
      }
      if (index < after.length) {
        const array = findNodeAtLocation(parseTree(text)!, keys)!;
        const last = array.children?.at(-1);
        const end = array.offset + array.length - 1;
        const scanner = createScanner(text, true);
        scanner.setPosition(last ? last.offset + last.length : array.offset + 1);
        scanner.scan();
        const trailing = text[scanner.getTokenOffset()] === ',';
        const indent = text.slice(0, array.offset).split('\n').at(-1)!.match(/^\s*/)?.[0] ?? '';
        const eol = formattingOptions.eol;
        const additions = after.slice(index).map(entry => JSON.stringify(entry, null, indentation).replaceAll('\n', eol + indent + indentation));
        const lines = additions.join(',' + eol + indent + indentation);
        const insert = `${indentation}${lines}${trailing ? ',' : ''}${eol}${indent}`;
        const prefix = text.slice(0, end);
        const lineStart = prefix.slice(prefix.lastIndexOf('\n') + 1);
        const padding = lineStart === indent ? '' : eol + indent;
        text = prefix + padding + insert + text.slice(end);
        if (last && !trailing) {
          const pos = last.offset + last.length;
          text = text.slice(0, pos) + ',' + text.slice(pos);
        }
      }
      return;
    }
    if (isPlainObject(before) && isPlainObject(after)) {
      for (const key of Object.keys(before)) {
        if (!Object.hasOwn(after, key)) text = applyEdits(text, removalEdits(text, [...keys, key]));
      }
      for (const key of Object.keys(after)) visit(before[key], after[key], [...keys, key]);
    } else {
      text = applyEdits(text, modify(text, keys, after, { formattingOptions }));
    }
  };
  visit(current, desired, []);
  if (!isDeepStrictEqual(parseConfigObject(text, filePath), desired)) {
    throw new Error('Configuration edit did not round-trip');
  }
  return bom + text;
}

export function writeConfig(
  config: ConfigObject,
  filePath: string,
  options?: { readonly forbidNativeTarget?: boolean },
): void {
  if (options?.forbidNativeTarget && NATIVE_FILE_NAMES.has(path.basename(filePath).toLowerCase())) {
    throw Object.assign(new Error(`Refusing to write Yuri configuration to native file: ${path.basename(filePath)}`), {
      code: 'NATIVE_CONFIG_READONLY',
    });
  }
  const desired = JSON.parse(JSON.stringify(config)) as ConfigObject;
  const content = editConfig(readText(filePath) ?? '', desired, filePath);
  parseConfigObject(content, filePath);
  let exists = false;
  try {
    fs.lstatSync(filePath);
    exists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // Resolve before staging: rename must replace the dotfile target, not its link.
  // lstat distinguishes new files from dangling links, whose realpath must fail.
  const targetPath = exists ? fs.realpathSync(filePath) : filePath;
  const original = readText(targetPath);
  if (content === original) return;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const temporaryPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    const mode = original === null ? 0o600 : fs.statSync(targetPath).mode & 0o777;
    fs.writeFileSync(temporaryPath, content, { encoding: 'utf8', flag: 'wx', mode });
    if (original !== null) {
      fs.chmodSync(temporaryPath, mode);
      fs.copyFileSync(targetPath, `${filePath}.yuri.backup`);
    }
    fs.renameSync(temporaryPath, targetPath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}
