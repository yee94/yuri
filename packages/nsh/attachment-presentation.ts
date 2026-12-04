import { isLikelyFileReferencePath, parseFileReference } from '../ui/src/components/chat/fileReferenceParser';
import { isMediaSource } from '../ui/src/components/chat/video';
import { contactDescriptorFrom, localAttachmentURI } from './attachments';
import { record, text, type Attachment, type ChatTarget, type Row } from './model';
import { resourceKind, resourcePath, resourceWithin } from './resources-model';
import type { RemoteRuntimeTarget } from './runtime';

export type NativeMediaSource =
  | { kind: 'inlineMedia'; name: string; mime: string; data: string }
  | { kind: 'publicMedia'; name: string; mime: string; url: string }
  | { kind: 'remoteMedia'; name: string; path: string; directory: string; target: RemoteRuntimeTarget };

export type NativeAttachmentSource = { kind: 'contact'; file: Extract<Attachment, { kind: 'contact' }> }
  | { kind: 'file'; path: string } | { kind: 'local'; uri: string } | { kind: 'direct'; src: string } | NativeMediaSource | { kind: 'unavailable' };

const servePrefix = '/api/fs/serve';
const rasterMime = /^image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|heic|heif)$/i;
const rasterDataURL = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|heic|heif);base64,[A-Za-z0-9+/]+={0,2}$/i;
const inlineMediaLimit = Math.ceil(4 * 1024 * 1024 / 3) * 4;
const mediaMime = /^(?:video|audio)\/[a-z\d][a-z\d.+-]*$/i;
function decodeImagePath(path: string): string {
  try { return decodeURIComponent(path); } catch { return path; }
}

function hostMediaPath(pathname: string, query: URLSearchParams, mime: string): string | undefined {
  if (pathname !== '/api/fs/raw') return;
  const [path, ...duplicates] = query.getAll('path');
  if (path?.startsWith('/') && !duplicates.length && isMediaSource(path, mime)) return resourcePath(path);
}

function mediaName(name: string, mime: string) {
  const basename = name.split(/[/\\]/).pop()?.trim() ?? '';
  if (basename && basename !== '.' && basename !== '..' && !/[\u0000-\u001f\u007f]/.test(basename)) return basename.slice(0, 120);
  const subtype = mime.split('/')[1]?.replace(/^x-/, '');
  return subtype ? `media.${subtype === 'mpeg' && mime.startsWith('audio/') ? 'mp3' : subtype}` : 'media';
}

function inlineMedia(name: string, mime: string, data: string): NativeMediaSource | undefined {
  if (data.length === 0 || data.length > inlineMediaLimit || !mediaMime.test(mime) || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return;
  const filename = mediaName(name, mime);
  if (['audio', 'video'].includes(resourceKind(filename, mime))) return { kind: 'inlineMedia', name: filename, mime, data };
}

function remoteMedia(source: string, mime: string, target: ChatTarget & { remote: RemoteRuntimeTarget }, origin: string): NativeAttachmentSource {
  if (!source || /^[/\\]{2}|^[?#]/.test(source)) return { kind: 'unavailable' };
  const prefix = `/api/hosts/${encodeURIComponent(target.remote.hostId)}`;
  const http = /^https?:/i.test(source);
  const routed = http ? new URL(source) : new URL(source, 'https://resource.invalid');
  if (routed.username || routed.password || (http && (!origin || routed.origin !== new URL(origin).origin))) return { kind: 'unavailable' };
  const localPath = routed.pathname.startsWith(`${prefix}/api/fs/`) ? routed.pathname.slice(prefix.length) : routed.pathname;
  const path = localPath === '/api/fs/raw' ? hostMediaPath(localPath, routed.searchParams, mime)
    : localPath.startsWith(`${servePrefix}/`) ? resourcePath(decodeImagePath(localPath.slice(servePrefix.length)))
    : http || /^\/api\//i.test(source) ? undefined
    : (() => {
      const local = nativeAttachmentSource({ url: source }, { ...target, remote: undefined }, '', origin);
      return local.kind === 'file' ? local.path : undefined;
    })();
  const directory = resourcePath(target.directory);
  if (!path || !resourceWithin(path, directory) || !['audio', 'video'].includes(resourceKind(path, mime))) return { kind: 'unavailable' };
  return { kind: 'remoteMedia', name: mediaName(path, mime), path, directory, target: target.remote };
}

/** Display admission does not convert an opaque contact ID into a filesystem path. */
export function nativeAttachmentSource(file: Row, target: ChatTarget, hostID: string, origin = '', draft = false): NativeAttachmentSource {
  if (!target.remote && target.kind === 'assistant' && typeof file.attachmentID === 'string') {
    if (file.kind === 'contact' && (file.hostID !== hostID || file.assistantID !== target.id)) return { kind: 'unavailable' };
    try {
      const descriptor = contactDescriptorFrom({ type: 'file', attachmentID: file.attachmentID, sha256: file.sha256, size: file.size, mime: file.mime,
        ...(file.filename === undefined ? {} : { filename: file.filename }), ...(file.generation === undefined ? {} : { generation: file.generation }) });
      return { kind: 'contact', file: { ...descriptor, kind: 'contact', hostID, assistantID: target.id, name: descriptor.filename ?? descriptor.attachmentID } };
    } catch { return { kind: 'unavailable' }; }
  }
  const bytes = text(file.data), bytesMime = text(file.mime).toLowerCase();
  const normalizedMime = bytesMime.split(';', 1)[0]!.trim();
  const mime = mediaMime.test(normalizedMime) ? normalizedMime : '';
  const name = nativeAttachmentName(file);
  const embedded = inlineMedia(name, mime, bytes);
  if (embedded) return embedded;
  if (bytes && bytes.length <= 35 * 1024 * 1024 && rasterMime.test(bytesMime) && /^[A-Za-z0-9+/]+={0,2}$/.test(bytes)) return { kind: 'direct', src: `data:${bytesMime};base64,${bytes}` };
  const source = (text(file.uri) || text(file.url) || text(record(file.source).uri)).trim();
  if (/^data:(?:video|audio)\//i.test(source)) {
    if (source.length > inlineMediaLimit + 128) return { kind: 'unavailable' };
    const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(source);
    return (match && inlineMedia(name, match[1]!.toLowerCase(), match[2]!)) || { kind: 'unavailable' };
  }
  if (draft && localAttachmentURI(source)) return { kind: 'local', uri: source };
  if (source.length <= 35 * 1024 * 1024 && rasterDataURL.test(source)) return { kind: 'direct', src: source };
  try {
    if (target.remote) return remoteMedia(source, mime, { ...target, remote: target.remote }, origin);
    if (source.startsWith('file:')) {
      const url = new URL(source);
      if (url.hostname && url.hostname !== 'localhost' || url.search || url.hash) return { kind: 'unavailable' };
      return { kind: 'file', path: resourcePath(decodeImagePath(url.pathname)) };
    }
    if (source.startsWith(`${servePrefix}/`)) return { kind: 'file', path: resourcePath(decodeImagePath(source.slice(servePrefix.length).split(/[?#]/, 1)[0]!)) };
    if (/^\/api\/fs\/raw(?:[?#]|$)/.test(source)) {
      const route = new URL(source, 'https://resource.invalid');
      const path = hostMediaPath(route.pathname, route.searchParams, bytesMime);
      return path ? { kind: 'file', path } : { kind: 'unavailable' };
    }
    if (source.startsWith('/') && !source.startsWith('//')) return { kind: 'file', path: resourcePath(decodeImagePath(source.split(/[?#]/, 1)[0]!)) };
    if (/^https?:/i.test(source)) {
      const url = new URL(source);
      if (url.username || url.password) return { kind: 'unavailable' };
      if (origin && url.origin === new URL(origin).origin) {
        if (url.pathname.startsWith(`${servePrefix}/`)) return { kind: 'file', path: resourcePath(decodeImagePath(url.pathname.slice(servePrefix.length))) };
        const path = hostMediaPath(url.pathname, url.searchParams, bytesMime);
        if (path) return { kind: 'file', path };
        return { kind: 'unavailable' };
      }
      if ([...url.searchParams.keys()].some(key => ['token', 'oc_client_token', 'yuri_url_token'].includes(key.toLowerCase()))) return { kind: 'unavailable' };
      const urlPath = decodeImagePath(url.pathname);
      if (['audio', 'video'].includes(resourceKind(urlPath, mime))) return { kind: 'publicMedia', name: mediaName(name || urlPath, mime), mime, url: url.href };
      return { kind: 'direct', src: source };
    }
    if (source && target.directory.startsWith('/') && !/^[a-z][a-z\d+.-]*:|^\/\/|^#/i.test(source)) {
      return { kind: 'file', path: resourcePath(`${target.directory}/${decodeImagePath(source.split(/[?#]/, 1)[0]!)}`) };
    }
  } catch { return { kind: 'unavailable' }; }
  return { kind: 'unavailable' };
}

export const nativeAttachmentName = (file: Row): string => text(file.name) || text(file.filename) || text(record(file.source).path).split('/').pop() || '';
export const nativeAttachmentImage = (file: Row): boolean => text(file.mime).startsWith('image/') || /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|heic|heif|tiff?)$/i.test(nativeAttachmentName(file));

export function nativeMarkdownLink(value: string, target: ChatTarget, hostID: string, origin?: string):
  { kind: 'file'; path: string; line?: number } | { kind: 'image'; src: string } | { kind: 'external'; href: string } | NativeMediaSource | null {
  const href = value.trim();
  if (!href || /^[#?]/.test(href)) return null;
  if (/^mailto:/i.test(href)) return target.remote ? null : { kind: 'external', href };
  const http = /^https?:/i.test(href);
  const fileURL = /^file:/i.test(href);
  const reference = http ? null : parseFileReference(href);
  const line = reference?.line;
  const localLocation = !http && !fileURL && line !== undefined && reference &&
    (reference.path.startsWith('/') || isLikelyFileReferencePath(reference.path));
  const url = localLocation ? reference.path : fileURL && line !== undefined ? href.replace(/#.*$|:\d+(?:-\d+|:\d+)?$/, '') : href;
  const source = nativeAttachmentSource({ url }, target, hostID, origin);
  if (source.kind === 'file') {
    return { kind: 'file', path: source.path, ...(line !== undefined && line > 0 ? { line } : {}) };
  }
  if (source.kind === 'publicMedia' || source.kind === 'inlineMedia' || source.kind === 'remoteMedia') return source;
  if (target.remote) return null;
  if (source.kind !== 'direct') return null;
  if (!http || nativeAttachmentImage({ filename: new URL(source.src).pathname })) return { kind: 'image', src: source.src };
  return { kind: 'external', href: source.src };
}
