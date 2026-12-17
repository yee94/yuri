import { record, type Connection } from './model';
import { resourceKind } from './resources-model';
import type { RemoteRuntimeTarget } from './runtime';
import type { RuntimeScope } from './runtime-scope';
import type { ScopeLaneRequest } from './kit';

export type DesktopFilePreviewKind = 'image' | 'system-open' | 'inspect';

export type DesktopLoadedFile =
  | { kind: 'text'; content: string }
  | { kind: 'binary' };

export type DesktopDownloadResult = 'saved' | 'cancelled';

export type DesktopNativeCall = <T>(
  name: string,
  body?: Record<string, unknown>,
  options?: { timeout: number },
) => Promise<T>;

export function desktopDownloadFilename(filePath: string, fallback = 'file.md'): string {
  const clean = filePath
    .split(/[?#]/, 1)[0]!
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  const base = clean.split('/').pop()?.trim() ?? '';
  return base || fallback;
}

export async function saveDesktopFileDownload(
  call: DesktopNativeCall,
  target:
    | { kind: 'text'; filePath: string; content: string }
    | { kind: 'lease'; lease: string }
    | {
        kind: 'hostFile';
        expectedHost: RuntimeScope;
        filePath: string;
        directory?: string;
        remote?: RemoteRuntimeTarget;
        filename?: string;
      },
): Promise<DesktopDownloadResult> {
  if (target.kind === 'text') {
    const res = await call<{ saved?: boolean; cancelled?: boolean; path?: string }>(
      'desktop.saveFile',
      {
        filename: desktopDownloadFilename(target.filePath),
        content: target.content,
      },
      { timeout: 0 },
    );
    return res?.saved === true ? 'saved' : 'cancelled';
  }
  if (target.kind === 'hostFile') {
    const res = await call<{ saved?: boolean; cancelled?: boolean; path?: string }>(
      'desktop.downloadFile',
      {
        expectedHost: target.expectedHost,
        path: target.filePath,
        filename: target.filename ?? desktopDownloadFilename(target.filePath),
        ...(target.directory ? { directory: target.directory } : {}),
        ...(target.remote ? { remote: target.remote } : {}),
      },
      { timeout: 0 },
    );
    return res?.saved === true ? 'saved' : 'cancelled';
  }
  const res = await call<{ completed?: boolean }>(
    'resources.present',
    { lease: target.lease, action: 'save' },
    { timeout: 0 },
  );
  return res?.completed === true ? 'saved' : 'cancelled';
}

/**
 * Extensions that Desktop should hand off to system apps / Finder directly
 * without fetching file bytes via `/api/fs/read` or `resources.read`.
 *
 * Intentionally excludes `.ts` (TypeScript), images (`.png`, `.svg`, ...),
 * and text/GUI-plugin document formats (`.md`, `.html`, `.eficy`, ...).
 */
const SYSTEM_OPEN_EXTS = new Set([
  // macOS / mobile / desktop app bundles, installers, disk images, binaries
  'app',
  'dmg',
  'pkg',
  'mpkg',
  'ipa',
  'apk',
  'aab',
  'exe',
  'msi',
  'appimage',
  'deb',
  'rpm',
  'iso',
  'img',
  'bin',
  'dll',
  'so',
  'dylib',
  'wasm',
  'node',
  'o',
  'a',
  'class',
  'pyc',
  'pyo',
  'elf',
  'bundle',
  'framework',
  'kext',
  'plugin',
  'xip',
  // Archives
  'zip',
  'tar',
  'gz',
  'tgz',
  'bz2',
  'xz',
  '7z',
  'rar',
  'zst',
  'lz4',
  'jar',
  'war',
  'ear',
  'whl',
  'egg',
  // Video & audio (aligns with Electron BinaryFileFallback: open with system app, no eager preload)
  'mp4',
  'm4v',
  'webm',
  'mov',
  'avi',
  'mkv',
  'flv',
  'wmv',
  'ogv',
  'm2ts',
  '3gp',
  'mp3',
  'm4a',
  'aac',
  'wav',
  'wave',
  'aif',
  'aiff',
  'caf',
  'flac',
  'oga',
  'ogg',
  'opus',
  'wma',
  'mid',
  'midi',
  // PDF, office docs, ebooks, fonts, databases, binary design assets, playlists
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'key',
  'pages',
  'numbers',
  'epub',
  'mobi',
  'ttf',
  'otf',
  'woff',
  'woff2',
  'eot',
  'sqlite',
  'sqlite3',
  'db',
  'icns',
  'ico',
  'psd',
  'ai',
  'sketch',
  'fig',
  'blend',
  'm3u',
  'm3u8',
  'pls',
  'mpd',
]);

function normalizedExtension(filePath: string): string {
  const clean = filePath
    .split(/[?#]/, 1)[0]!
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  const base = clean.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

export function isDesktopSystemOpenPath(filePath: string): boolean {
  if (!filePath.trim()) return false;
  const ext = normalizedExtension(filePath);
  if (ext && SYSTEM_OPEN_EXTS.has(ext)) return true;
  const kind = resourceKind(filePath.replace(/\/+$/, ''));
  return kind === 'pdf' || kind === 'video' || kind === 'audio' || kind === 'binary';
}

export function classifyDesktopFilePreviewKind(filePath: string): DesktopFilePreviewKind {
  if (!filePath.trim()) return 'inspect';
  const trimmed = filePath.replace(/\/+$/, '');
  const kind = resourceKind(trimmed);
  if (kind === 'image' || kind === 'svg') return 'image';
  if (isDesktopSystemOpenPath(trimmed)) return 'system-open';
  return 'inspect';
}

export function isNotAFileStatError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const normalized = message.toLowerCase();
  return (
    normalized.includes('not a file') ||
    normalized.includes('not_a_file') ||
    normalized.includes('is a directory') ||
    normalized.includes('eisdir')
  );
}

function isLoopbackHostUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function isDesktopLocalMachineConnection(
  connection: Pick<Connection, 'id' | 'url' | 'transport'> | null | undefined,
  remote?: unknown,
): boolean {
  if (remote) return false;
  if (!connection) return true;
  if (connection.transport === 'relay' || connection.transport === 'ssh') return false;
  return connection.id === 'local' || isLoopbackHostUrl(connection.url);
}

export function extractDesktopFileText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  const res = record(raw);
  if (typeof res.content === 'string') return res.content;
  if (typeof res.text === 'string') return res.text;
  if (typeof res.data === 'string') return res.data;
  if (raw !== null && raw !== undefined && typeof raw === 'object') {
    return JSON.stringify(raw, null, 2);
  }
  return '';
}

/**
 * Mirrors Electron `FilesView` stat-before-read contract:
 * 1. Check `/api/fs/stat` first.
 * 2. If the target is a binary file or a directory/bundle (`isBinary === true`,
 *    `isFile === false`, or `Specified path is not a file`), return `{ kind: 'binary' }`
 *    without ever calling `/api/fs/read`.
 * 3. Propagate other stat errors directly rather than reading blind.
 * 4. Read UTF-8 text via `/api/fs/read` only for confirmed non-binary files.
 */
export async function loadDesktopFileContent(
  request: ScopeLaneRequest,
  filePath: string,
  directory?: string,
): Promise<DesktopLoadedFile> {
  const params = new URLSearchParams({ path: filePath });
  if (directory) params.set('directory', directory);
  const queryString = params.toString();

  let statRaw: unknown;
  try {
    statRaw = await request(`/api/fs/stat?${queryString}`);
  } catch (error) {
    if (isNotAFileStatError(error)) return { kind: 'binary' };
    throw error;
  }

  const stat = record(statRaw);
  if (stat.isBinary === true || stat.isFile === false) {
    return { kind: 'binary' };
  }

  const rawContent = await request(`/api/fs/read?${queryString}`);
  return { kind: 'text', content: extractDesktopFileText(rawContent) };
}
