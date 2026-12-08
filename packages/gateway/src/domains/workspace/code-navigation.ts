import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Effect } from 'effect';
import type { GatewayConfigData } from '../../core/config.ts';
import type { NativeEngineService } from '../../core/native-engine.ts';
import type { GatewayRouter, RouteContext } from '../../core/router.ts';
import { canonicalize, expandPath, isWithin, type FsService } from './fs-service.ts';
import { body, fail, json, required, route, text } from './http.ts';

export interface CodePosition {
  readonly line: number;
  readonly column: number;
}

export interface CodeRange {
  readonly start: CodePosition;
  readonly end: CodePosition;
}

export interface CodeDefinitionLocation {
  readonly path: string;
  readonly relativePath: string;
  readonly range: CodeRange;
  readonly preview?: string;
  readonly kind?: 'import' | 'definition';
}

export type CodeDefinitionSource = 'lsp' | 'ts-service' | 'static';

export interface CodeDefinitionResponse {
  readonly source: CodeDefinitionSource;
  readonly symbol: string;
  readonly originRange?: CodeRange;
  readonly locations: ReadonlyArray<CodeDefinitionLocation>;
  readonly lspWarming?: boolean;
}

export interface LspServerCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly languageId: string;
  readonly serverKey: string;
}

export interface CodeNavigationServiceDeps {
  readonly config: GatewayConfigData;
  readonly native: NativeEngineService;
  readonly fs: FsService;
  readonly maxLspServers?: number;
  readonly idleTimeoutMs?: number;
  readonly hoverTimeoutMs?: number;
  readonly jumpTimeoutMs?: number;
  readonly resolveLspCommand?: (languageId: string, workspaceRoot: string) => LspServerCommand | null;
  readonly spawnLsp?: typeof spawn;
  readonly enableEmbeddedTs?: boolean;
  readonly now?: () => number;
}

export type CodeNavigationService = ReturnType<typeof createCodeNavigationService>;

const DEFAULT_MAX_LSP_SERVERS = 2;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_HOVER_TIMEOUT_MS = 400;
const DEFAULT_JUMP_TIMEOUT_MS = 2500;
const FAILED_LSP_BACKOFF_MS = 30_000;
const MAX_CONTENT_OVERRIDE_BYTES = 2 * 1024 * 1024;
const MAX_RESULT_LOCATIONS = 20;

const IDENT_CHAR = /[A-Za-z0-9_$]/;
const KEYWORD_BLOCKLIST = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue', 'return',
  'try', 'catch', 'finally', 'throw', 'new', 'typeof', 'instanceof', 'void', 'delete', 'in', 'of',
  'const', 'let', 'var', 'function', 'class', 'extends', 'implements', 'interface', 'type', 'enum',
  'import', 'export', 'from', 'as', 'async', 'await', 'yield', 'true', 'false', 'null', 'undefined',
  'this', 'super', 'static', 'public', 'private', 'protected', 'readonly', 'abstract', 'declare',
  'fn', 'pub', 'mod', 'use', 'struct', 'trait', 'impl', 'match', 'mut', 'ref', 'self', 'Self',
  'crate', 'where', 'loop', 'move', 'unsafe', 'extern', 'dyn', 'func', 'package', 'go', 'defer',
  'chan', 'select', 'range', 'map', 'def', 'elif', 'pass', 'lambda', 'with', 'nonlocal', 'global',
  'None', 'True', 'False', 'and', 'or', 'not', 'is',
]);

const EXT_TO_LANGUAGE: Readonly<Record<string, string>> = {
  '.ts': 'typescript',
  '.tsx': 'typescriptreact',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascriptreact',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.rs': 'rust',
  '.swift': 'swift',
  '.go': 'go',
  '.py': 'python',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hh': 'cpp',
  '.mm': 'objective-cpp',
  '.m': 'objective-c',
  '.lua': 'lua',
};

const TS_JS_LANGUAGES = new Set(['typescript', 'typescriptreact', 'javascript', 'javascriptreact']);

export function detectLanguageId(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  return EXT_TO_LANGUAGE[ext] ?? null;
}

function serverGroupForLanguage(languageId: string): string {
  if (TS_JS_LANGUAGES.has(languageId)) return 'ts-js';
  if (languageId === 'c' || languageId === 'cpp' || languageId === 'objective-c' || languageId === 'objective-cpp') {
    return 'c-cpp';
  }
  return languageId;
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBinary(name: string, extraDirs: ReadonlyArray<string> = []): string | null {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const home = os.homedir();
  const standardDirs =
    process.platform === 'win32'
      ? []
      : [
          path.join(home, '.cargo', 'bin'),
          path.join(home, '.local', 'bin'),
          path.join(home, 'go', 'bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin',
          '/usr/bin',
        ];
  const dirs = [...extraDirs, ...pathDirs, ...standardDirs];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function workspaceNodeBinDirs(workspaceRoot: string): string[] {
  const dirs: string[] = [];
  let cur = path.resolve(workspaceRoot);
  for (let i = 0; i < 6; i++) {
    const bin = path.join(cur, 'node_modules', '.bin');
    if (fs.existsSync(bin)) dirs.push(bin);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

export function defaultResolveLspCommand(languageId: string, workspaceRoot: string): LspServerCommand | null {
  const group = serverGroupForLanguage(languageId);
  if (group === 'ts-js') {
    const extra = workspaceNodeBinDirs(workspaceRoot);
    const tsLs = findBinary('typescript-language-server', extra);
    if (tsLs) return { command: tsLs, args: ['--stdio'], languageId, serverKey: group };
    const vtsls = findBinary('vtsls', extra);
    if (vtsls) return { command: vtsls, args: ['--stdio'], languageId, serverKey: group };
    return null;
  }
  if (group === 'rust') {
    const bin = findBinary('rust-analyzer');
    return bin ? { command: bin, args: [], languageId, serverKey: group } : null;
  }
  if (group === 'swift') {
    const bin = findBinary('sourcekit-lsp');
    return bin ? { command: bin, args: [], languageId, serverKey: group } : null;
  }
  if (group === 'go') {
    const bin = findBinary('gopls');
    return bin ? { command: bin, args: [], languageId, serverKey: group } : null;
  }
  if (group === 'python') {
    const based = findBinary('basedpyright-langserver');
    if (based) return { command: based, args: ['--stdio'], languageId, serverKey: group };
    const pyright = findBinary('pyright-langserver');
    if (pyright) return { command: pyright, args: ['--stdio'], languageId, serverKey: group };
    const pylsp = findBinary('pylsp');
    if (pylsp) return { command: pylsp, args: [], languageId, serverKey: group };
    return null;
  }
  if (group === 'c-cpp') {
    const bin = findBinary('clangd');
    return bin ? { command: bin, args: ['--background-index=false'], languageId, serverKey: group } : null;
  }
  if (group === 'lua') {
    const bin = findBinary('lua-language-server');
    return bin ? { command: bin, args: [], languageId, serverKey: group } : null;
  }
  return null;
}

function splitLines(content: string): string[] {
  return content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

function positionToOffset(lines: ReadonlyArray<string>, pos: CodePosition): number {
  const lineIdx = Math.max(0, Math.min(lines.length - 1, pos.line));
  let offset = 0;
  for (let i = 0; i < lineIdx; i++) {
    offset += lines[i]!.length + 1;
  }
  const lineText = lines[lineIdx] ?? '';
  return offset + Math.max(0, Math.min(lineText.length, pos.column));
}

function offsetToPosition(lines: ReadonlyArray<string>, offset: number): CodePosition {
  let remaining = Math.max(0, offset);
  for (let i = 0; i < lines.length; i++) {
    const len = lines[i]!.length;
    if (remaining <= len) return { line: i, column: remaining };
    remaining -= len + 1;
  }
  const lastLine = Math.max(0, lines.length - 1);
  return { line: lastLine, column: (lines[lastLine] ?? '').length };
}

export function extractSymbolAt(
  lines: ReadonlyArray<string>,
  line: number,
  column: number,
): { symbol: string; range: CodeRange } | null {
  const lineText = lines[line];
  if (!lineText) return null;
  let idx = Math.max(0, Math.min(lineText.length - 1, column));
  if (!IDENT_CHAR.test(lineText[idx] ?? '')) {
    if (idx > 0 && IDENT_CHAR.test(lineText[idx - 1] ?? '')) {
      idx -= 1;
    } else {
      return null;
    }
  }
  let start = idx;
  while (start > 0 && IDENT_CHAR.test(lineText[start - 1] ?? '')) start -= 1;
  let end = idx + 1;
  while (end < lineText.length && IDENT_CHAR.test(lineText[end] ?? '')) end += 1;
  const symbol = lineText.slice(start, end);
  if (!symbol || /^\d+$/.test(symbol)) return null;
  return {
    symbol,
    range: {
      start: { line, column: start },
      end: { line, column: end },
    },
  };
}

function extractImportSpecifierAt(
  lineText: string,
  line: number,
  column: number,
): { specifier: string; range: CodeRange; rustMod?: boolean } | null {
  const rustModRe = /\b(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/g;
  for (const match of lineText.matchAll(rustModRe)) {
    const modName = match[1];
    if (!modName) continue;
    const fullStart = match.index ?? 0;
    const nameOffset = match[0].lastIndexOf(modName);
    if (nameOffset < 0) continue;
    const start = fullStart + nameOffset;
    const end = start + modName.length;
    if (column >= start && column <= end) {
      return {
        specifier: `./${modName}`,
        range: { start: { line, column: start }, end: { line, column: end } },
        rustMod: true,
      };
    }
  }
  const patterns = [
    /(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s+(['"])([^'"]+)\1/g,
    /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
    /\bimport\s+(['"])([^'"]+)\1/g,
    /\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
    /#include\s+(["<])([^">]+)[">]/g,
  ];
  for (const re of patterns) {
    for (const match of lineText.matchAll(re)) {
      const specifier = match[2];
      if (!specifier) continue;
      const fullStart = match.index ?? 0;
      const specOffsetInMatch = match[0].lastIndexOf(specifier);
      if (specOffsetInMatch < 0) continue;
      const start = fullStart + specOffsetInMatch;
      const end = start + specifier.length;
      if (column >= start - 1 && column <= end + 1) {
        return {
          specifier,
          range: { start: { line, column: start }, end: { line, column: end } },
        };
      }
    }
  }
  return null;
}

const RESOLVABLE_EXTS = [
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.json', '.css', '.rs', '.swift', '.go', '.py', '.h', '.hpp', '.c', '.cpp', '.md',
];

function stripJsonComments(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/,\s*([}\]])/g, '$1');
}

function loadTsConfigPaths(
  fromFile: string,
  workspaceRoot: string,
): { baseDir: string; paths: Record<string, string[]> } | null {
  let cur = path.dirname(fromFile);
  for (let i = 0; i < 8; i++) {
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const cfgPath = path.join(cur, name);
      if (fs.existsSync(cfgPath)) {
        try {
          const parsed = JSON.parse(stripJsonComments(fs.readFileSync(cfgPath, 'utf8'))) as {
            compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
          };
          const pathsMap = parsed.compilerOptions?.paths;
          if (pathsMap && typeof pathsMap === 'object') {
            const baseDir = parsed.compilerOptions?.baseUrl
              ? path.resolve(cur, parsed.compilerOptions.baseUrl)
              : cur;
            return { baseDir, paths: pathsMap };
          }
        } catch {
          // Ignore malformed config and keep walking.
        }
      }
    }
    if (path.resolve(cur) === path.resolve(workspaceRoot)) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function tryResolveFileCandidate(basePath: string): string | null {
  const candidates: string[] = [];
  if (/\.(?:mjs|cjs|js|jsx)$/i.test(basePath)) {
    const stem = basePath.replace(/\.(?:mjs|cjs|js|jsx)$/i, '');
    candidates.push(basePath, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  } else {
    candidates.push(basePath);
    for (const ext of RESOLVABLE_EXTS) candidates.push(`${basePath}${ext}`);
  }
  for (const ext of RESOLVABLE_EXTS) candidates.push(path.join(basePath, `index${ext}`));
  candidates.push(path.join(basePath, 'mod.rs'));
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

function resolveImportPath(specifier: string, fromFile: string, workspaceRoot: string): string | null {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    return tryResolveFileCandidate(path.resolve(path.dirname(fromFile), specifier));
  }
  if (specifier.startsWith('/')) {
    return tryResolveFileCandidate(path.join(workspaceRoot, specifier));
  }
  const tsPaths = loadTsConfigPaths(fromFile, workspaceRoot);
  if (tsPaths) {
    for (const [pattern, targets] of Object.entries(tsPaths.paths)) {
      if (!Array.isArray(targets)) continue;
      if (pattern.includes('*')) {
        const [prefix, suffix] = pattern.split('*');
        if (specifier.startsWith(prefix!) && specifier.endsWith(suffix ?? '')) {
          const wild = specifier.slice(prefix!.length, specifier.length - (suffix?.length ?? 0));
          for (const target of targets) {
            const mapped = path.resolve(tsPaths.baseDir, target.replace('*', wild));
            const found = tryResolveFileCandidate(mapped);
            if (found) return found;
          }
        }
      } else if (pattern === specifier) {
        for (const target of targets) {
          const found = tryResolveFileCandidate(path.resolve(tsPaths.baseDir, target));
          if (found) return found;
        }
      }
    }
  }
  return null;
}

interface ParsedImportBinding {
  readonly localName: string;
  readonly importedName: string; // 'default' | '*' | named
  readonly specifier: string;
}

function parseImportBindings(content: string): ParsedImportBinding[] {
  const bindings: ParsedImportBinding[] = [];
  const importRe = /^\s*import\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;?/gm;
  for (const match of content.matchAll(importRe)) {
    const clause = (match[1] ?? '').trim();
    const specifier = match[2] ?? '';
    if (!clause || !specifier) continue;

    // Namespace import: * as foo
    const nsMatch = /\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(clause);
    if (nsMatch?.[1]) {
      bindings.push({ localName: nsMatch[1], importedName: '*', specifier });
    }

    // Named imports: { a, b as c, type d }
    const braceMatch = /\{([\s\S]*?)\}/.exec(clause);
    if (braceMatch?.[1]) {
      for (const rawItem of braceMatch[1].split(',')) {
        const item = rawItem.replace(/\btype\s+/g, '').trim();
        if (!item) continue;
        const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(item);
        if (asMatch?.[1] && asMatch[2]) {
          bindings.push({ localName: asMatch[2], importedName: asMatch[1], specifier });
        } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(item)) {
          bindings.push({ localName: item, importedName: item, specifier });
        }
      }
    }

    // Default import: Foo or Foo, { ... }
    const beforeBrace = clause.split('{')[0]?.split('*')[0]?.replace(/,\s*$/, '').trim();
    if (beforeBrace && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(beforeBrace)) {
      bindings.push({ localName: beforeBrace, importedName: 'default', specifier });
    }
  }
  return bindings;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function declarationRegexesForSymbol(symbol: string): RegExp[] {
  const escaped = escapeRegExp(symbol);
  return [
    // TS/JS/Swift/Rust/Go/Python declarations
    new RegExp(
      `(?:^|[\\s;])(?:export\\s+(?:default\\s+)?|pub(?:\\([^)]*\\))?\\s+|public\\s+|private\\s+|internal\\s+|open\\s+|protected\\s+)?(?:declare\\s+)?(?:async\\s+)?(?:function\\*?|class|interface|type|enum|const|let|var|fn|struct|trait|mod|def|func|protocol|actor|extension|macro_rules!)\\s+(${escaped})(?![A-Za-z0-9_$])`,
    ),
    // Class / object method definition: `foo(` or `async foo(`
    new RegExp(
      `^\\s*(?:(?:public|private|protected|static|readonly|override|async|get|set)\\s+)*(${escaped})\\s*(?:<[^>{}\\n]*>)?\\s*\\([^)]*\\)\\s*(?::[^={\\n]+)?\\s*\\{`,
    ),
    // Export default symbol
    new RegExp(`^\\s*export\\s+default\\s+(?:async\\s+)?(?:function|class)?\\s*(${escaped})(?![A-Za-z0-9_$])`),
  ];
}

function findDeclarationsInLines(
  lines: ReadonlyArray<string>,
  symbol: string,
  preferDefault = false,
): Array<{ line: number; column: number; endColumn: number; preview: string }> {
  const results: Array<{ line: number; column: number; endColumn: number; preview: string }> = [];
  if (preferDefault) {
    const defaultRe = /^\s*export\s+default\b/;
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]!;
      if (defaultRe.test(lineText)) {
        const col = Math.max(0, lineText.indexOf('default'));
        results.push({ line: i, column: col, endColumn: col + 7, preview: lineText.trim().slice(0, 160) });
      }
    }
    if (results.length > 0) return results;
  }

  const patterns = declarationRegexesForSymbol(symbol);
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i]!;
    if (!lineText.includes(symbol)) continue;
    for (const re of patterns) {
      const match = re.exec(lineText);
      if (match) {
        const symCol = lineText.indexOf(symbol, match.index);
        const column = symCol >= 0 ? symCol : match.index;
        results.push({
          line: i,
          column,
          endColumn: column + symbol.length,
          preview: lineText.trim().slice(0, 160),
        });
        break;
      }
    }
  }
  return results;
}

function findReExportTarget(content: string, symbol: string): { specifier: string; exportedAs: string } | null {
  const escaped = escapeRegExp(symbol);
  const namedRe = new RegExp(
    `export\\s+(?:type\\s+)?\\{[^}]*\\b(?:([A-Za-z_$][A-Za-z0-9_$]*)\\s+as\\s+)?${escaped}\\b[^}]*\\}\\s+from\\s+['"]([^'"]+)['"]`,
  );
  const match = namedRe.exec(content);
  if (match?.[2]) {
    return { specifier: match[2], exportedAs: match[1] || symbol };
  }
  return null;
}

async function readLinePreview(filePath: string, line: number): Promise<string | undefined> {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const lines = splitLines(raw);
    const textLine = lines[line];
    return typeof textLine === 'string' ? textLine.trim().slice(0, 160) : undefined;
  } catch {
    return undefined;
  }
}

function isSamePosition(
  fileA: string,
  lineA: number,
  colA: number,
  fileB: string,
  rangeB: CodeRange,
): boolean {
  if (path.resolve(fileA) !== path.resolve(fileB)) return false;
  if (lineA < rangeB.start.line || lineA > rangeB.end.line) return false;
  if (lineA === rangeB.start.line && colA < rangeB.start.column) return false;
  if (lineA === rangeB.end.line && colA > rangeB.end.column) return false;
  return true;
}

function dedupeLocations(locations: ReadonlyArray<CodeDefinitionLocation>): CodeDefinitionLocation[] {
  const seen = new Set<string>();
  const out: CodeDefinitionLocation[] = [];
  for (const loc of locations) {
    const key = `${path.resolve(loc.path)}:${loc.range.start.line}:${loc.range.start.column}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(loc);
    if (out.length >= MAX_RESULT_LOCATIONS) break;
  }
  return out;
}

// ============================================================================
// Track 1: Lazy-started JSON-RPC LSP Process Pool (LRU + Idle Reclamation)
// ============================================================================

interface JsonRpcResponse {
  readonly id?: number;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string };
}

class LspProcessClient {
  readonly key: string;
  readonly workspaceRoot: string;
  readonly serverKey: string;
  private readonly proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buffer: Buffer = Buffer.alloc(0);
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly openedDocs = new Map<string, { version: number; content: string }>();
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private closed = false;
  lastUsedAt: number;

  constructor(
    key: string,
    workspaceRoot: string,
    command: LspServerCommand,
    spawnImpl: typeof spawn,
    now: () => number,
    onExit: () => void,
  ) {
    this.key = key;
    this.workspaceRoot = workspaceRoot;
    this.serverKey = command.serverKey;
    this.lastUsedAt = now();
    this.proc = spawnImpl(command.command, [...command.args], {
      cwd: workspaceRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });

    this.proc.stdout.on('data', (chunk: Buffer) => {
      this.handleStdout(chunk);
    });
    this.proc.stderr.on('data', () => {
      // Drain stderr to prevent child pipe backpressure.
    });
    this.proc.on('error', () => {
      this.markDead();
      onExit();
    });
    this.proc.on('exit', () => {
      this.markDead();
      onExit();
    });
  }

  isAlive(): boolean {
    return !this.closed && this.proc.exitCode === null && !this.proc.killed;
  }

  isReady(): boolean {
    return this.isAlive() && this.initialized;
  }

  private markDead() {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error('LSP server exited'));
    }
    this.pending.clear();
  }

  private writeFrame(payload: Record<string, unknown>) {
    if (!this.isAlive() || !this.proc.stdin.writable) return;
    const bodyStr = JSON.stringify(payload);
    const bodyBytes = Buffer.byteLength(bodyStr, 'utf8');
    const header = `Content-Length: ${bodyBytes}\r\n\r\n`;
    this.proc.stdin.write(header + bodyStr, 'utf8');
  }

  private sendNotification(method: string, params: unknown) {
    this.writeFrame({ jsonrpc: '2.0', method, params });
  }

  private sendRequest(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (!this.isAlive()) return Promise.reject(new Error('LSP server not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`LSP request ${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.writeFrame({ jsonrpc: '2.0', id, method, params });
    });
  }

  private handleStdout(chunk: Buffer) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const headerText = this.buffer.subarray(0, headerEnd).toString('ascii');
      const lengthMatch = /content-length:\s*(\d+)/i.exec(headerText);
      if (!lengthMatch?.[1]) {
        // Malformed frame header; drop past delimiter.
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const contentLength = Number.parseInt(lengthMatch[1], 10);
      const totalLength = headerEnd + 4 + contentLength;
      if (this.buffer.length < totalLength) return;
      const jsonText = this.buffer.subarray(headerEnd + 4, totalLength).toString('utf8');
      this.buffer = this.buffer.subarray(totalLength);
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(jsonText) as JsonRpcResponse;
      } catch {
        continue;
      }
      this.dispatchMessage(msg);
    }
  }

  private dispatchMessage(msg: JsonRpcResponse) {
    if (typeof msg.id === 'number' && !msg.method) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || `LSP error ${msg.error.code ?? -1}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Respond to server-initiated requests so servers like rust-analyzer / clangd don't stall.
    if (typeof msg.id === 'number' && typeof msg.method === 'string') {
      if (msg.method === 'workspace/configuration') {
        const items = Array.isArray((msg.params as { items?: unknown[] } | undefined)?.items)
          ? ((msg.params as { items: unknown[] }).items).map(() => ({}))
          : [];
        this.writeFrame({ jsonrpc: '2.0', id: msg.id, result: items });
      } else {
        this.writeFrame({ jsonrpc: '2.0', id: msg.id, result: null });
      }
    }
  }

  ensureInitialized(timeoutMs: number): Promise<void> {
    if (this.initialized) return Promise.resolve();
    if (!this.initPromise) {
      const rootUri = pathToFileURL(this.workspaceRoot).href;
      this.initPromise = this.sendRequest(
        'initialize',
        {
          processId: process.pid,
          rootUri,
          rootPath: this.workspaceRoot,
          workspaceFolders: [{ uri: rootUri, name: path.basename(this.workspaceRoot) }],
          capabilities: {
            textDocument: {
              definition: { dynamicRegistration: false, linkSupport: true },
              synchronization: { dynamicRegistration: false, didSave: false },
            },
            workspace: {
              workspaceFolders: true,
              configuration: true,
            },
          },
        },
        15_000,
      )
        .then(() => {
          this.initialized = true;
          this.sendNotification('initialized', {});
        })
        .catch((err) => {
          this.initPromise = null;
          throw err;
        });
    }

    if (timeoutMs <= 0) return this.initPromise;
    return Promise.race([
      this.initPromise,
      new Promise<void>((_resolve, reject) => {
        setTimeout(() => reject(new Error('LSP_WARMING')), timeoutMs);
      }),
    ]);
  }

  syncDocument(filePath: string, languageId: string, content: string) {
    const uri = pathToFileURL(filePath).href;
    const existing = this.openedDocs.get(uri);
    if (!existing) {
      this.openedDocs.set(uri, { version: 1, content });
      this.sendNotification('textDocument/didOpen', {
        textDocument: { uri, languageId, version: 1, text: content },
      });
      return;
    }
    if (existing.content !== content) {
      const nextVersion = existing.version + 1;
      this.openedDocs.set(uri, { version: nextVersion, content });
      this.sendNotification('textDocument/didChange', {
        textDocument: { uri, version: nextVersion },
        contentChanges: [{ text: content }],
      });
    }
  }

  async definition(
    filePath: string,
    languageId: string,
    content: string,
    position: CodePosition,
    timeoutMs: number,
  ): Promise<{ originRange?: CodeRange; rawLocations: Array<{ uri: string; range: CodeRange }> }> {
    const start = Date.now();
    await this.ensureInitialized(timeoutMs);
    this.syncDocument(filePath, languageId, content);
    const remaining = Math.max(150, timeoutMs - (Date.now() - start));
    const result = await this.sendRequest(
      'textDocument/definition',
      {
        textDocument: { uri: pathToFileURL(filePath).href },
        position: { line: position.line, character: position.column },
      },
      remaining,
    );
    return normalizeLspDefinitionResult(result);
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    try {
      await this.sendRequest('shutdown', null, 800).catch(() => {});
      this.sendNotification('exit', null);
    } catch {
      // Ignore shutdown send failures.
    }
    this.markDead();
    try {
      this.proc.kill('SIGTERM');
    } catch {
      // Ignore kill errors.
    }
  }
}

interface RawLspRange {
  start?: { line?: number; character?: number };
  end?: { line?: number; character?: number };
}

function toCodeRange(raw: RawLspRange | undefined): CodeRange | null {
  if (!raw?.start || typeof raw.start.line !== 'number' || typeof raw.start.character !== 'number') {
    return null;
  }
  const endLine = typeof raw.end?.line === 'number' ? raw.end.line : raw.start.line;
  const endChar = typeof raw.end?.character === 'number' ? raw.end.character : raw.start.character;
  return {
    start: { line: Math.max(0, raw.start.line), column: Math.max(0, raw.start.character) },
    end: { line: Math.max(0, endLine), column: Math.max(0, endChar) },
  };
}

function normalizeLspDefinitionResult(
  raw: unknown,
): { originRange?: CodeRange; rawLocations: Array<{ uri: string; range: CodeRange }> } {
  if (!raw) return { rawLocations: [] };
  const items = Array.isArray(raw) ? raw : [raw];
  let originRange: CodeRange | undefined;
  const rawLocations: Array<{ uri: string; range: CodeRange }> = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    // LocationLink
    if (typeof obj.targetUri === 'string') {
      const range =
        toCodeRange(obj.targetSelectionRange as RawLspRange | undefined) ??
        toCodeRange(obj.targetRange as RawLspRange | undefined);
      if (range) rawLocations.push({ uri: obj.targetUri, range });
      if (!originRange) {
        originRange = toCodeRange(obj.originSelectionRange as RawLspRange | undefined) ?? undefined;
      }
      continue;
    }
    // Location
    if (typeof obj.uri === 'string') {
      const range = toCodeRange(obj.range as RawLspRange | undefined);
      if (range) rawLocations.push({ uri: obj.uri, range });
    }
  }
  return { originRange, rawLocations };
}

// ============================================================================
// Track 1.5: Embedded TypeScript Compiler Language Service (Zero External LSP)
// ============================================================================

type TsModule = typeof import('typescript');

interface TsServiceEntry {
  readonly key: string;
  readonly ts: TsModule;
  readonly service: import('typescript').LanguageService;
  readonly overrides: Map<string, { version: number; content: string }>;
  readonly fileVersions: Map<string, number>;
  readonly rootFiles: Set<string>;
  lastUsedAt: number;
}

function loadWorkspaceTypeScript(workspaceRoot: string, filePath: string): TsModule | null {
  const probeDirs = [path.dirname(filePath), workspaceRoot];
  for (const startDir of probeDirs) {
    let cur = path.resolve(startDir);
    for (let i = 0; i < 6; i++) {
      const candidate = path.join(cur, 'node_modules', 'typescript', 'package.json');
      if (fs.existsSync(candidate)) {
        try {
          const req = createRequire(candidate);
          return req('typescript') as TsModule;
        } catch {
          // Try parent or fallback.
        }
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return null;
}

function findNearestTsConfig(filePath: string, workspaceRoot: string): string | null {
  let cur = path.dirname(filePath);
  for (let i = 0; i < 8; i++) {
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const candidate = path.join(cur, name);
      if (fs.existsSync(candidate)) return candidate;
    }
    if (path.resolve(cur) === path.resolve(workspaceRoot)) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

class EmbeddedTsPool {
  private readonly entries = new Map<string, TsServiceEntry>();
  private readonly maxEntries: number;
  private readonly idleTimeoutMs: number;
  private readonly now: () => number;

  constructor(maxEntries: number, idleTimeoutMs: number, now: () => number) {
    this.maxEntries = maxEntries;
    this.idleTimeoutMs = idleTimeoutMs;
    this.now = now;
  }

  private getOrCreate(workspaceRoot: string, filePath: string): TsServiceEntry | null {
    const configPath = findNearestTsConfig(filePath, workspaceRoot);
    const key = configPath ?? workspaceRoot;
    const existing = this.entries.get(key);
    if (existing) {
      existing.lastUsedAt = this.now();
      this.entries.delete(key);
      this.entries.set(key, existing);
      return existing;
    }

    const ts = loadWorkspaceTypeScript(workspaceRoot, filePath);
    if (!ts) return null;

    let compilerOptions: import('typescript').CompilerOptions = {
      allowJs: true,
      checkJs: false,
      jsx: ts.JsxEmit.Preserve,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
    };
    const rootFiles = new Set<string>([filePath]);

    if (configPath) {
      try {
        const readRes = ts.readConfigFile(configPath, ts.sys.readFile);
        if (!readRes.error && readRes.config) {
          const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, path.dirname(configPath));
          compilerOptions = { ...compilerOptions, ...parsed.options };
          for (const f of parsed.fileNames) rootFiles.add(path.resolve(f));
        }
      } catch {
        // Fall back to default compiler options.
      }
    }

    const overrides = new Map<string, { version: number; content: string }>();
    const fileVersions = new Map<string, number>();

    const host: import('typescript').LanguageServiceHost = {
      getScriptFileNames: () => Array.from(rootFiles),
      getScriptVersion: (fileName) => {
        const normalized = path.resolve(fileName);
        const ov = overrides.get(normalized);
        if (ov) return `ov:${ov.version}`;
        const v = fileVersions.get(normalized) ?? 0;
        try {
          const st = fs.statSync(normalized);
          return `${v}:${st.mtimeMs}:${st.size}`;
        } catch {
          return `${v}`;
        }
      },
      getScriptSnapshot: (fileName) => {
        const normalized = path.resolve(fileName);
        const ov = overrides.get(normalized);
        if (ov) return ts.ScriptSnapshot.fromString(ov.content);
        if (!fs.existsSync(normalized)) return undefined;
        try {
          return ts.ScriptSnapshot.fromString(fs.readFileSync(normalized, 'utf8'));
        } catch {
          return undefined;
        }
      },
      getCurrentDirectory: () => (configPath ? path.dirname(configPath) : workspaceRoot),
      getCompilationSettings: () => compilerOptions,
      getDefaultLibFileName: (opts) => ts.getDefaultLibFilePath(opts),
      fileExists: ts.sys.fileExists,
      readFile: ts.sys.readFile,
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
      realpath: ts.sys.realpath,
    };

    const service = ts.createLanguageService(host, ts.createDocumentRegistry());
    const entry: TsServiceEntry = {
      key,
      ts,
      service,
      overrides,
      fileVersions,
      rootFiles,
      lastUsedAt: this.now(),
    };

    if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = this.entries.get(oldestKey);
        this.entries.delete(oldestKey);
        evicted?.service.dispose();
      }
    }
    this.entries.set(key, entry);
    return entry;
  }

  definition(
    workspaceRoot: string,
    filePath: string,
    lines: ReadonlyArray<string>,
    position: CodePosition,
    overrideContent?: string,
  ): {
    originRange?: CodeRange;
    locations: Array<{ path: string; range: CodeRange; kind: 'import' | 'definition' }>;
  } | null {
    const entry = this.getOrCreate(workspaceRoot, filePath);
    if (!entry) return null;

    const normalized = path.resolve(filePath);
    entry.rootFiles.add(normalized);
    if (overrideContent !== undefined) {
      const prev = entry.overrides.get(normalized);
      if (!prev || prev.content !== overrideContent) {
        entry.overrides.set(normalized, { version: (prev?.version ?? 0) + 1, content: overrideContent });
      }
    } else if (entry.overrides.has(normalized)) {
      entry.overrides.delete(normalized);
      entry.fileVersions.set(normalized, (entry.fileVersions.get(normalized) ?? 0) + 1);
    }

    const offset = positionToOffset(lines, position);
    const info = entry.service.getDefinitionAndBoundSpan(normalized, offset);
    if (!info?.definitions || info.definitions.length === 0) {
      return { locations: [] };
    }

    const originRange: CodeRange = {
      start: offsetToPosition(lines, info.textSpan.start),
      end: offsetToPosition(lines, info.textSpan.start + info.textSpan.length),
    };

    const locations: Array<{ path: string; range: CodeRange; kind: 'import' | 'definition' }> = [];
    for (const def of info.definitions) {
      const targetPath = path.resolve(def.fileName);
      const sourceFile = entry.service.getProgram()?.getSourceFile(targetPath);
      let startPos: CodePosition = { line: 0, column: 0 };
      let endPos: CodePosition = { line: 0, column: 0 };
      if (sourceFile) {
        const s = sourceFile.getLineAndCharacterOfPosition(def.textSpan.start);
        const e = sourceFile.getLineAndCharacterOfPosition(def.textSpan.start + def.textSpan.length);
        startPos = { line: s.line, column: s.character };
        endPos = { line: e.line, column: e.character };
      } else if (fs.existsSync(targetPath)) {
        const targetLines = splitLines(fs.readFileSync(targetPath, 'utf8'));
        startPos = offsetToPosition(targetLines, def.textSpan.start);
        endPos = offsetToPosition(targetLines, def.textSpan.start + def.textSpan.length);
      }
      locations.push({
        path: targetPath,
        range: { start: startPos, end: endPos },
        kind: def.kind === 'script' || def.kind === 'module' ? 'import' : 'definition',
      });
    }

    return { originRange, locations };
  }

  reclaimIdle() {
    const cutoff = this.now() - this.idleTimeoutMs;
    for (const [key, entry] of this.entries) {
      if (entry.lastUsedAt < cutoff) {
        this.entries.delete(key);
        entry.service.dispose();
      }
    }
  }

  activeKeys(): string[] {
    return Array.from(this.entries.keys());
  }

  close() {
    for (const entry of this.entries.values()) {
      try {
        entry.service.dispose();
      } catch {
        // Ignore dispose errors.
      }
    }
    this.entries.clear();
  }
}

// ============================================================================
// Main Service Factory
// ============================================================================

export function createCodeNavigationService(deps: CodeNavigationServiceDeps) {
  const {
    native,
    fs: fsService,
    maxLspServers = DEFAULT_MAX_LSP_SERVERS,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    hoverTimeoutMs = DEFAULT_HOVER_TIMEOUT_MS,
    jumpTimeoutMs = DEFAULT_JUMP_TIMEOUT_MS,
    resolveLspCommand = defaultResolveLspCommand,
    spawnLsp = spawn,
    enableEmbeddedTs = true,
    now = () => Date.now(),
  } = deps;

  const lspClients = new Map<string, LspProcessClient>();
  const failedBackoff = new Map<string, number>();
  const tsPool = new EmbeddedTsPool(maxLspServers, idleTimeoutMs, now);

  const sweepTimer = setInterval(() => {
    const cutoff = now() - idleTimeoutMs;
    for (const [key, client] of lspClients) {
      if (!client.isAlive() || client.lastUsedAt < cutoff) {
        lspClients.delete(key);
        void client.shutdown();
      }
    }
    tsPool.reclaimIdle();
  }, Math.max(15_000, Math.min(60_000, Math.floor(idleTimeoutMs / 2))));
  sweepTimer.unref?.();

  const evictOldestLspIfNeeded = () => {
    while (lspClients.size >= maxLspServers) {
      const oldestKey = lspClients.keys().next().value;
      if (oldestKey === undefined) break;
      const client = lspClients.get(oldestKey);
      lspClients.delete(oldestKey);
      if (client) void client.shutdown();
    }
  };

  const getOrStartLspClient = (
    languageId: string,
    workspaceRoot: string,
  ): LspProcessClient | null => {
    const command = resolveLspCommand(languageId, workspaceRoot);
    if (!command) return null;
    const key = `${workspaceRoot}\0${command.serverKey}`;

    const existing = lspClients.get(key);
    if (existing?.isAlive()) {
      existing.lastUsedAt = now();
      lspClients.delete(key);
      lspClients.set(key, existing);
      return existing;
    }
    if (existing) lspClients.delete(key);

    const backoffUntil = failedBackoff.get(key);
    if (backoffUntil && backoffUntil > now()) return null;

    evictOldestLspIfNeeded();
    const client = new LspProcessClient(key, workspaceRoot, command, spawnLsp, now, () => {
      if (lspClients.get(key) === client) {
        lspClients.delete(key);
      }
      failedBackoff.set(key, now() + FAILED_LSP_BACKOFF_MS);
    });
    lspClients.set(key, client);
    return client;
  };

  const filterReadableLocations = async (
    workspaceRoot: string,
    currentFile: string,
    currentPos: CodePosition,
    raw: ReadonlyArray<{ path: string; range: CodeRange; preview?: string; kind?: 'import' | 'definition' }>,
  ): Promise<CodeDefinitionLocation[]> => {
    const out: CodeDefinitionLocation[] = [];
    for (const item of raw) {
      let canonicalTarget: string;
      try {
        canonicalTarget = await canonicalize(item.path);
      } catch {
        continue;
      }
      if (!(await fsService.isReadable(canonicalTarget))) continue;
      if (isSamePosition(currentFile, currentPos.line, currentPos.column, canonicalTarget, item.range)) {
        continue;
      }
      const relativePath = isWithin(workspaceRoot, canonicalTarget)
        ? path.relative(workspaceRoot, canonicalTarget) || path.basename(canonicalTarget)
        : canonicalTarget;
      const preview = item.preview ?? (await readLinePreview(canonicalTarget, item.range.start.line));
      out.push({
        path: canonicalTarget,
        relativePath,
        range: item.range,
        ...(preview ? { preview } : {}),
        ...(item.kind ? { kind: item.kind } : {}),
      });
      if (out.length >= MAX_RESULT_LOCATIONS) break;
    }
    return dedupeLocations(out);
  };

  const resolveStaticDefinitions = async (input: {
    readonly workspaceRoot: string;
    readonly filePath: string;
    readonly content: string;
    readonly lines: ReadonlyArray<string>;
    readonly line: number;
    readonly column: number;
    readonly mode: 'hover' | 'jump';
  }): Promise<{ symbol: string; originRange?: CodeRange; locations: CodeDefinitionLocation[] }> => {
    const { workspaceRoot, filePath, content, lines, line, column, mode } = input;
    const lineText = lines[line] ?? '';

    // 1. Direct import / include string literal target
    const importSpec = extractImportSpecifierAt(lineText, line, column);
    if (importSpec) {
      const target = resolveImportPath(importSpec.specifier, filePath, workspaceRoot);
      if (target) {
        const locations = await filterReadableLocations(workspaceRoot, filePath, { line, column }, [
          {
            path: target,
            range: { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } },
            kind: 'import',
          },
        ]);
        if (locations.length > 0) {
          return { symbol: importSpec.specifier, originRange: importSpec.range, locations };
        }
      }
    }

    const extracted = extractSymbolAt(lines, line, column);
    if (!extracted || KEYWORD_BLOCKLIST.has(extracted.symbol)) {
      return { symbol: extracted?.symbol ?? '', locations: [] };
    }
    const { symbol, range: originRange } = extracted;

    const candidates: Array<{ path: string; range: CodeRange; preview?: string; kind?: 'import' | 'definition' }> = [];

    // 2. Imported binding targeted resolution (fast & high precision)
    const bindings = parseImportBindings(content).filter((b) => b.localName === symbol);
    for (const binding of bindings) {
      let targetFile = resolveImportPath(binding.specifier, filePath, workspaceRoot);
      let targetSymbol = binding.importedName;
      for (let hop = 0; hop < 2 && targetFile; hop++) {
        let targetRaw: string;
        try {
          targetRaw = await fsp.readFile(targetFile, 'utf8');
        } catch {
          break;
        }
        if (targetSymbol === '*') {
          candidates.push({
            path: targetFile,
            range: { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } },
            kind: 'import',
          });
          break;
        }
        const targetLines = splitLines(targetRaw);
        const decls = findDeclarationsInLines(targetLines, targetSymbol, targetSymbol === 'default');
        if (decls.length > 0) {
          for (const d of decls) {
            candidates.push({
              path: targetFile,
              range: {
                start: { line: d.line, column: d.column },
                end: { line: d.line, column: d.endColumn },
              },
              preview: d.preview,
              kind: 'definition',
            });
          }
          break;
        }
        const reExport = findReExportTarget(targetRaw, targetSymbol);
        if (!reExport) {
          candidates.push({
            path: targetFile,
            range: { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } },
            kind: 'import',
          });
          break;
        }
        targetFile = resolveImportPath(reExport.specifier, targetFile, workspaceRoot);
        targetSymbol = reExport.exportedAs;
      }
    }

    // 3. Local declarations in the same file
    const localDecls = findDeclarationsInLines(lines, symbol);
    for (const d of localDecls) {
      candidates.push({
        path: filePath,
        range: {
          start: { line: d.line, column: d.column },
          end: { line: d.line, column: d.endColumn },
        },
        preview: d.preview,
        kind: 'definition',
      });
    }

    const immediate = await filterReadableLocations(workspaceRoot, filePath, { line, column }, candidates);
    if (immediate.length > 0) {
      return { symbol, originRange, locations: immediate };
    }

    // 4. Rust-accelerated workspace declaration search (skip overly short names on hover)
    if (symbol.length < 2 || (mode === 'hover' && symbol.length < 3)) {
      return { symbol, originRange, locations: [] };
    }

    const escaped = escapeRegExp(symbol);
    const searchRegex = `(?:function\\*?|class|interface|type|enum|const|let|var|fn|struct|trait|mod|def|func|protocol|actor)\\s+${escaped}\\b`;
    const matches = await Effect.runPromise(
      native.fsSearchContent({
        root: workspaceRoot,
        query: searchRegex,
        regex: true,
        caseSensitive: true,
        limit: 40,
      }),
    ).catch(() => []);

    const currentDir = path.dirname(filePath);
    const currentExt = path.extname(filePath).toLowerCase();
    const ranked = matches
      .map((m) => {
        const fullPath = path.isAbsolute(m.path) ? m.path : path.join(workspaceRoot, m.path);
        const lineIdx = Math.max(0, m.line - 1);
        const symCol = m.preview.indexOf(symbol);
        const colIdx = symCol >= 0 ? symCol : Math.max(0, m.column - 1);
        let score = 0;
        if (path.dirname(fullPath) === currentDir) score += 30;
        if (path.extname(fullPath).toLowerCase() === currentExt) score += 20;
        if (/\b(?:export|pub)\b/.test(m.preview)) score += 15;
        if (/\.test\.|\.spec\.|fixture/i.test(fullPath)) score -= 15;
        return {
          score,
          path: fullPath,
          range: {
            start: { line: lineIdx, column: colIdx },
            end: { line: lineIdx, column: colIdx + symbol.length },
          },
          preview: m.preview.trim().slice(0, 160),
          kind: 'definition' as const,
        };
      })
      .sort((a, b) => b.score - a.score);

    const workspaceLocations = await filterReadableLocations(workspaceRoot, filePath, { line, column }, ranked);
    return { symbol, originRange, locations: workspaceLocations };
  };

  const resolveDefinition = async (
    ctx: RouteContext,
    input: {
      readonly directory?: string;
      readonly path: string;
      readonly line: number;
      readonly column: number;
      readonly content?: string;
      readonly mode: 'hover' | 'jump';
    },
  ): Promise<CodeDefinitionResponse> => {
    const filePath = await fsService.authorizeRead(ctx, required(input.path, 'Path'), 'read');
    const stats = await fsp.stat(filePath).catch(() => null);
    if (!stats?.isFile()) throw fail(400, 'not_a_file', 'Specified path is not a file');

    let workspaceRoot = path.dirname(filePath);
    if (input.directory) {
      const candidateRoot = await canonicalize(expandPath(input.directory));
      const rootStat = await fsp.stat(candidateRoot).catch(() => null);
      if (rootStat?.isDirectory() && (await fsService.isReadable(candidateRoot))) {
        workspaceRoot = candidateRoot;
      }
    }

    let content: string;
    if (typeof input.content === 'string') {
      if (Buffer.byteLength(input.content, 'utf8') > MAX_CONTENT_OVERRIDE_BYTES) {
        throw fail(413, 'content_too_large', 'Content override exceeds limit');
      }
      content = input.content;
    } else {
      content = await fsp.readFile(filePath, 'utf8');
    }

    const lines = splitLines(content);
    const line = Math.max(0, Math.min(Math.max(0, lines.length - 1), Math.floor(input.line)));
    const column = Math.max(0, Math.floor(input.column));
    const languageId = detectLanguageId(filePath);
    const extracted = extractSymbolAt(lines, line, column);
    const importSpecAtPos = extractImportSpecifierAt(lines[line] ?? '', line, column);
    const resolvedSymbol = importSpecAtPos?.specifier ?? extracted?.symbol ?? '';
    const timeoutMs = input.mode === 'hover' ? hoverTimeoutMs : jumpTimeoutMs;

    let lspWarming = false;

    // Track 1: Real LSP server (lazy-started, bounded LRU, idle-reclaimed)
    if (languageId) {
      const client = getOrStartLspClient(languageId, workspaceRoot);
      if (client) {
        try {
          const lspRes = await client.definition(filePath, languageId, content, { line, column }, timeoutMs);
          const rawLocations: Array<{ path: string; range: CodeRange; kind: 'definition' }> = [];
          for (const item of lspRes.rawLocations) {
            if (!item.uri.startsWith('file://')) continue;
            try {
              rawLocations.push({ path: fileURLToPath(item.uri), range: item.range, kind: 'definition' });
            } catch {
              // Skip invalid file URIs.
            }
          }
          const locations = await filterReadableLocations(workspaceRoot, filePath, { line, column }, rawLocations);
          if (locations.length > 0) {
            return {
              source: 'lsp',
              symbol: extracted?.symbol ?? '',
              originRange: lspRes.originRange ?? extracted?.range,
              locations,
            };
          }
        } catch (err) {
          if (err instanceof Error && err.message === 'LSP_WARMING') {
            lspWarming = true;
          }
          // Fall through cleanly to Track 1.5 / Track 2.
        }
      }
    }

    // Track 1.5: Embedded TypeScript Compiler Language Service (when no external TS LSP is installed)
    if (enableEmbeddedTs && languageId && TS_JS_LANGUAGES.has(languageId)) {
      try {
        const tsRes = tsPool.definition(
          workspaceRoot,
          filePath,
          lines,
          { line, column },
          typeof input.content === 'string' ? input.content : undefined,
        );
        if (tsRes && tsRes.locations.length > 0) {
          const locations = await filterReadableLocations(workspaceRoot, filePath, { line, column }, tsRes.locations);
          if (locations.length > 0) {
            return {
              source: 'ts-service',
              symbol: resolvedSymbol,
              originRange: tsRes.originRange ?? importSpecAtPos?.range ?? extracted?.range,
              locations,
              ...(lspWarming ? { lspWarming: true } : {}),
            };
          }
        }
      } catch {
        // Fall through to static resolution.
      }
    }

    // Track 2: Static import & Rust-accelerated workspace declaration fallback
    const fallback = await resolveStaticDefinitions({
      workspaceRoot,
      filePath,
      content,
      lines,
      line,
      column,
      mode: input.mode,
    });
    return {
      source: 'static',
      symbol: fallback.symbol,
      ...(fallback.originRange ? { originRange: fallback.originRange } : {}),
      locations: fallback.locations,
      ...(lspWarming ? { lspWarming: true } : {}),
    };
  };

  const register = (router: GatewayRouter) => {
    router.post(
      '/api/code/definition',
      route(async (ctx) => {
        const input = await body(ctx);
        const filePath = required(input.path, 'Path');
        const directory = text(input.directory) || undefined;
        const line = typeof input.line === 'number' && Number.isFinite(input.line) ? input.line : -1;
        const column = typeof input.column === 'number' && Number.isFinite(input.column) ? input.column : -1;
        if (line < 0 || column < 0) {
          throw fail(400, 'validation_error', 'Valid 0-based line and column are required');
        }
        const mode = input.mode === 'hover' ? 'hover' : 'jump';
        const content = typeof input.content === 'string' ? input.content : undefined;
        const result = await resolveDefinition(ctx, { directory, path: filePath, line, column, content, mode });
        return json(result);
      }),
    );

    router.get(
      '/api/code/capabilities',
      route(async (ctx) => {
        const dirParam = text(ctx.query.get('directory'));
        let workspaceRoot = '';
        if (dirParam) {
          const candidate = await canonicalize(expandPath(dirParam));
          if (await fsService.isReadable(candidate)) workspaceRoot = candidate;
        }
        const probeLanguages = ['typescript', 'rust', 'swift', 'go', 'python', 'cpp', 'lua'] as const;
        const availableLsp: Record<string, string | null> = {};
        if (workspaceRoot) {
          for (const lang of probeLanguages) {
            availableLsp[lang] = resolveLspCommand(lang, workspaceRoot)?.command ?? null;
          }
        }
        return json({
          definition: true,
          dualTrack: true,
          maxLspServers,
          idleTimeoutMs,
          activeLspServers: Array.from(lspClients.values()).map((c) => ({
            workspaceRoot: c.workspaceRoot,
            serverKey: c.serverKey,
            ready: c.isReady(),
          })),
          activeTsServices: tsPool.activeKeys().length,
          ...(workspaceRoot ? { availableLsp } : {}),
        });
      }),
    );
  };

  const close = async () => {
    clearInterval(sweepTimer);
    const active = Array.from(lspClients.values());
    lspClients.clear();
    tsPool.close();
    await Promise.all(active.map((client) => client.shutdown()));
  };

  return {
    register,
    close,
    activeLspCount: () => lspClients.size,
    activeTsCount: () => tsPool.activeKeys().length,
  };
}
