export type ResourceEntry = { name: string; path: string; isDirectory: boolean; size?: number };
export type ResourceKind = 'text' | 'svg' | 'image' | 'pdf' | 'video' | 'audio' | 'binary';
export type ResourcePreview = 'quicklook' | 'avkit' | 'svg-image' | 'unsupported';
export type DirectResourcePreviewKind = 'image' | 'media';
export type ResourceStat = { size: number; mtimeMs: number; isBinary: boolean };
export type ResourceContent = { kind: ResourceKind; preview?: ResourcePreview; previewError?: string; text?: string; thumbnail?: string; mediaUrl?: string; width?: number; height?: number; lease: string; size: number; stat?: ResourceStat };
export const RESOURCE_TEXT_LIMIT = 1_000_000, RESOURCE_BINARY_LIMIT = 25 * 1024 * 1024;

const PLAYLIST_EXTS = new Set(['m3u', 'm3u8', 'pls', 'mpd']);
const PLAYLIST_MIMES = new Set(['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl', 'application/dash+xml']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'heif', 'bmp', 'tiff']);
const VIDEO_EXTS = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv', 'ogg']);
const AUDIO_EXTS = new Set(['mp3', 'm4a', 'aac', 'wav', 'wave', 'aif', 'aiff', 'caf', 'flac', 'oga', 'opus']);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

/** Format admission is not codec support: Swift must probe the protected local asset. */
export function resourceKind(path: string, mime = '', binary = false, containsNull = false): ResourceKind {
  const name = path.split('/').pop() ?? '', ext = name.lastIndexOf('.') > 0 ? name.split('.').pop()?.toLowerCase() ?? '' : '';
  const type = mime.split(';')[0].trim().toLowerCase();
  if (PLAYLIST_EXTS.has(ext) || PLAYLIST_MIMES.has(type)) return 'binary';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (ext === 'svg' || type === 'image/svg+xml') return 'svg';
  if (ext === 'pdf') return 'pdf';
  return type.startsWith('video/') ? 'video' : type.startsWith('audio/') ? 'audio' : VIDEO_EXTS.has(ext) ? 'video' : AUDIO_EXTS.has(ext) ? 'audio' : binary || containsNull ? 'binary' : 'text';
}
export const resourceCanPreview = (c: ResourceContent): boolean => (c.preview !== undefined ? c.preview !== 'unsupported' : c.kind === 'image' || c.kind === 'pdf');
export const directResourcePreviewKind = (path: string, mime = ''): DirectResourcePreviewKind | null => { const k = resourceKind(path, mime); return k === 'image' ? 'image' : k === 'video' || k === 'audio' ? 'media' : null; };
export const resourceAbsolute = (path: string) => path.startsWith('/') || /^[a-z]:[\\/]/i.test(path);
export function resolveResourcePath(filePath: string, directory: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  if (resourceAbsolute(normalized)) return normalized;
  const base = directory.replace(/\\/g, '/').replace(/\/+$/, '');
  return directory ? `${base}/${normalized}` : normalized;
}
const resourceRoot = (path: string) => path.startsWith('/') ? '/' : path.slice(0, 3);
export function resourcePath(value: string): string {
  const path = value.replace(/\\/g, '/');
  if (!resourceAbsolute(path) || path.includes('\0')) throw new Error('Invalid resource path');
  const root = resourceRoot(path);
  const segs: string[] = [];
  for (const part of path.slice(root.length).split('/')) { if (!part || part === '.') continue; if (part === '..') segs.pop(); else segs.push(part); }
  return root + segs.join('/');
}
export const resourceName = (path: string) => {
  const normalized = resourcePath(path);
  return normalized.split('/').pop() || normalized;
};
export const resourceWithin = (path: string, root: string) => path === root || path.startsWith(root.endsWith('/') ? root : root + '/');
export function resourceParent(path: string, root?: string): string | null {
  const normalized = resourcePath(path), volume = resourceRoot(normalized), base = root === undefined ? volume : resourcePath(root);
  const parent = normalized.slice(0, Math.max(volume.length, normalized.lastIndexOf('/')));
  return normalized !== base && resourceWithin(parent, base) ? parent : null;
}
export function resourceEntries(value: unknown, root: string): ResourceEntry[] {
  if (!isObj(value) || !Array.isArray(value.entries)) throw new Error('Invalid file listing');
  return value.entries.map((entry: unknown) => {
    if (!isObj(entry) || typeof entry.path !== 'string' || typeof entry.isDirectory !== 'boolean') throw new Error('Invalid file entry');
    const path = resourcePath(entry.path);
    if (!resourceWithin(path, root)) throw new Error('File entry outside project');
    return { path, name: resourceName(path), isDirectory: entry.isDirectory, ...(typeof entry.size === 'number' ? { size: entry.size } : {}) };
  }).sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
}
/** Every new load invalidates the preceding load, including failures and Host changes. */
export function resourceFence(currentHost: () => number) {
  let revision = 0;
  return { begin() { const host = currentHost(), token = ++revision; return () => token === revision && host === currentHost(); }, cancel() { revision++; } };
}
export const resourceServeRoute = (path: string) => '/api/fs/serve/' + resourcePath(path).replace(/^\//, '').split('/').map(encodeURIComponent).join('/');
export const resourceFindRoute = (directory: string, query: string) => `/api/fs/find?location%5Bdirectory%5D=${encodeURIComponent(directory)}&query=${encodeURIComponent(query)}&limit=40&type=file`;
export const resourceWatchable = (path: string) => resourceKind(path) !== 'image';
export function resourceStatFrom(value: unknown): ResourceStat {
  if (!isObj(value) || value.isFile !== true || typeof value.size !== 'number' || !Number.isFinite(value.size) || value.size < 0 || typeof value.mtimeMs !== 'number' || !Number.isFinite(value.mtimeMs) || typeof value.isBinary !== 'boolean') throw new Error('Invalid file stat');
  return { size: value.size, mtimeMs: value.mtimeMs, isBinary: value.isBinary };
}
export function resourceSearchEntries(value: unknown, directory: string, root: string): ResourceEntry[] {
  if (!isObj(value) || !Array.isArray(value.data)) throw new Error('Invalid file search');
  return value.data.map((item: unknown) => {
    if (!isObj(item) || typeof item.path !== 'string' || (item.type !== 'file' && item.type !== 'directory')) throw new Error('Invalid search entry');
    const path = resourcePath(`${directory}/${item.path}`);
    if (!resourceWithin(path, root)) throw new Error('File outside project');
    return { path, name: resourceName(path), isDirectory: item.type === 'directory' };
  });
}
