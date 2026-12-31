import { isLikelyFileReferencePath, parseFileReference } from '../ui/src/components/chat/fileReferenceParser';
import { isMediaSource } from '../ui/src/components/chat/video';
import { contactDescriptorFrom, localAttachmentURI } from './attachments';
import { parseNativeDeepLink } from './deep-links';
import { record, text, type Attachment, type ChatTarget, type Row } from './model';
import { resourceAbsolute, resourceKind, resourceParent, resourcePath, resourceWithin } from './resources-model';
import type { RemoteRuntimeTarget } from './runtime';

export type NativeMediaSource = { kind: 'inlineMedia'; name: string; mime: string; data: string } | { kind: 'publicMedia'; name: string; mime: string; url: string } | { kind: 'remoteMedia'; name: string; path: string; directory: string; target: RemoteRuntimeTarget };
export type NativeAttachmentSource = { kind: 'contact'; file: Extract<Attachment, { kind: 'contact' }> } | { kind: 'file'; path: string } | { kind: 'local'; uri: string } | { kind: 'direct'; src: string } | NativeMediaSource | { kind: 'unavailable' };
export type NativeMarkdownLink =
  | { kind: 'file'; path: string; line?: number }
  | { kind: 'image'; src: string }
  | { kind: 'external'; href: string }
  | { kind: 'session'; sessionId: string; directory?: string }
  | NativeMediaSource;

const servePrefix = '/api/fs/serve', inlineMediaLimit = Math.ceil(4 * 1024 * 1024 / 3) * 4, UNAVAILABLE: NativeAttachmentSource = { kind: 'unavailable' };
const rasterMime = /^image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|heic|heif)$/i, rasterDataURL = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|heic|heif);base64,[A-Za-z0-9+/]+={0,2}$/i;
const mediaMime = /^(?:video|audio)\/[a-z\d][a-z\d.+-]*$/i, b64Re = /^[A-Za-z0-9+/]+={0,2}$/;
const decodePath = (p: string) => { try { return decodeURIComponent(p); } catch { return p; } }, stripQuery = (s: string) => decodePath(s.split(/[?#]/, 1)[0]!);
const isAudioVideo = (path: string, mime: string) => { const k = resourceKind(path, mime); return k === 'audio' || k === 'video'; };
const isImagePath = (path: string) => { const kind = resourceKind(path); return kind === 'image' || kind === 'svg'; };
const hostUrlPath = (pathname: string) => resourcePath(decodePath(pathname).replace(/^\/(?=[a-z]:\/)/i, ''));
const hostFsPath = (pathname: string, query: URLSearchParams, mime: string, directory?: string): string | undefined => {
  if (pathname.startsWith(`${servePrefix}/`)) return hostUrlPath(pathname.slice(servePrefix.length));
  if (pathname !== '/api/fs/raw') return;
  const [path, ...dups] = query.getAll('path');
  if (path && resourceAbsolute(path) && !dups.length && (isMediaSource(path, mime) || isImagePath(path) || directory && resourceWithin(resourcePath(path), directory))) return resourcePath(path);
};
const mediaName = (name: string, mime: string) => {
  const base = name.split(/[/\\]/).pop()?.trim() ?? '';
  if (base && base !== '.' && base !== '..' && !/[\u0000-\u001f\u007f]/.test(base)) return base.slice(0, 120);
  const sub = mime.split('/')[1]?.replace(/^x-/, ''); return sub ? `media.${sub === 'mpeg' && mime.startsWith('audio/') ? 'mp3' : sub}` : 'media';
};
const inlineMedia = (name: string, mime: string, data: string): NativeMediaSource | undefined => {
  if (!data || data.length > inlineMediaLimit || !mediaMime.test(mime) || !b64Re.test(data)) return;
  const filename = mediaName(name, mime); if (isAudioVideo(filename, mime)) return { kind: 'inlineMedia', name: filename, mime, data };
};
function remoteMedia(source: string, mime: string, target: ChatTarget & { remote: RemoteRuntimeTarget }, origin: string): NativeAttachmentSource {
  if (!source || /^[/\\]{2}|^[?#]/.test(source)) return UNAVAILABLE;
  const prefix = `/api/hosts/${encodeURIComponent(target.remote.hostId)}`, http = /^https?:/i.test(source), routed = http ? new URL(source) : new URL(source, 'https://resource.invalid');
  if (routed.username || routed.password || (http && (!origin || routed.origin !== new URL(origin).origin))) return UNAVAILABLE;
  const localPath = routed.pathname.startsWith(`${prefix}/api/fs/`) ? routed.pathname.slice(prefix.length) : routed.pathname, directory = resourcePath(target.directory);
  const path = hostFsPath(localPath, routed.searchParams, mime, directory) ?? (http || /^\/api\//i.test(source) ? undefined : (() => { const l = nativeAttachmentSource({ url: source }, { ...target, remote: undefined }, '', origin); return l.kind === 'file' ? l.path : undefined; })());
  if (!path || path.startsWith('/') !== directory.startsWith('/')) return UNAVAILABLE;
  const image = isImagePath(path);
  if (!image && !isAudioVideo(path, mime)) return target.kind === 'session' && resourceWithin(path, directory) ? { kind: 'file', path } : UNAVAILABLE;
  // Generated images can live beside the project. The remote Host authorizes the exact file.
  const root = resourceWithin(path, directory) ? directory : image ? resourceParent(path) : null;
  return root ? { kind: 'remoteMedia', name: mediaName(path, mime), path, directory: root, target: target.remote } : UNAVAILABLE;
}

/** Display admission does not convert an opaque contact ID into a filesystem path. */
export function nativeAttachmentSource(file: Row, target: ChatTarget, hostID: string, origin = '', draft = false): NativeAttachmentSource {
  if (!target.remote && target.kind === 'assistant' && typeof file.attachmentID === 'string') {
    if (file.kind === 'contact' && (file.hostID !== hostID || file.assistantID !== target.id)) return UNAVAILABLE;
    try { const d = contactDescriptorFrom({ type: 'file', attachmentID: file.attachmentID, sha256: file.sha256, size: file.size, mime: file.mime, ...(file.filename === undefined ? {} : { filename: file.filename }), ...(file.generation === undefined ? {} : { generation: file.generation }) }); return { kind: 'contact', file: { ...d, kind: 'contact', hostID, assistantID: target.id, name: d.filename ?? d.attachmentID } }; } catch { return UNAVAILABLE; }
  }
  const bytes = text(file.data), bytesMime = text(file.mime).toLowerCase(), normMime = bytesMime.split(';', 1)[0]!.trim(), mime = mediaMime.test(normMime) ? normMime : '', name = nativeAttachmentName(file);
  const embedded = inlineMedia(name, mime, bytes); if (embedded) return embedded;
  if (bytes && bytes.length <= 35 * 1024 * 1024 && rasterMime.test(bytesMime) && b64Re.test(bytes)) return { kind: 'direct', src: `data:${bytesMime};base64,${bytes}` };
  const source = (text(file.uri) || text(file.url) || text(record(file.source).uri)).trim();
  if (/^data:(?:video|audio)\//i.test(source)) { const m = source.length <= inlineMediaLimit + 128 ? /^data:([^;,]+);base64,([\s\S]+)$/i.exec(source) : null; return (m && inlineMedia(name, m[1]!.toLowerCase(), m[2]!)) || UNAVAILABLE; }
  if (draft && localAttachmentURI(source)) return { kind: 'local', uri: source };
  if (source.length <= 35 * 1024 * 1024 && rasterDataURL.test(source)) return { kind: 'direct', src: source };
  try {
    if (target.remote) return remoteMedia(source, mime, { ...target, remote: target.remote }, origin);
    if (source.startsWith('file:')) { const url = new URL(source); return (url.hostname && url.hostname !== 'localhost') || url.search || url.hash ? UNAVAILABLE : { kind: 'file', path: hostUrlPath(url.pathname) }; }
    if (source.startsWith(`${servePrefix}/`) || /^\/api\/fs\/raw(?:[?#]|$)/.test(source)) { const r = new URL(source, 'https://resource.invalid'), p = hostFsPath(r.pathname, r.searchParams, bytesMime); return p ? { kind: 'file', path: p } : UNAVAILABLE; }
    if (resourceAbsolute(source) && !source.startsWith('//')) return { kind: 'file', path: resourcePath(stripQuery(source)) };
    if (/^https?:/i.test(source)) {
      const url = new URL(source); if (url.username || url.password) return UNAVAILABLE;
      if (origin && url.origin === new URL(origin).origin) { const p = hostFsPath(url.pathname, url.searchParams, bytesMime); return p ? { kind: 'file', path: p } : UNAVAILABLE; }
      if ([...url.searchParams.keys()].some(k => ['token', 'oc_client_token', 'yuri_url_token'].includes(k.toLowerCase()))) return UNAVAILABLE;
      const urlPath = decodePath(url.pathname);
      return isAudioVideo(urlPath, mime) ? { kind: 'publicMedia', name: mediaName(name || urlPath, mime), mime, url: url.href } : { kind: 'direct', src: source };
    }
    if (source && resourceAbsolute(target.directory) && !/^[a-z][a-z\d+.-]*:|^\/\/|^#/i.test(source)) return { kind: 'file', path: resourcePath(`${target.directory}/${stripQuery(source)}`) };
  } catch { return UNAVAILABLE; }
  return UNAVAILABLE;
}
export const nativeAttachmentName = (file: Row): string => text(file.name) || text(file.filename) || text(record(file.source).path).split('/').pop() || '';
export const nativeAttachmentImage = (file: Row): boolean => text(file.mime).startsWith('image/') || /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|heic|heif|tiff?)$/i.test(nativeAttachmentName(file));
export const nativeAttachmentVideo = (file: Row): boolean => {
  const mime = text(file.mime).toLowerCase();
  if (mime.startsWith('video/')) return true;
  const nameOrUrl = nativeAttachmentName(file) || text(file.url) || text(file.uri) || text(record(file.source).uri);
  return resourceKind(stripQuery(nameOrUrl), mime) === 'video';
};
export const nativeAttachmentAudio = (file: Row): boolean => {
  const mime = text(file.mime).toLowerCase();
  if (mime.startsWith('audio/')) return true;
  const nameOrUrl = nativeAttachmentName(file) || text(file.url) || text(file.uri) || text(record(file.source).uri);
  return resourceKind(stripQuery(nameOrUrl), mime) === 'audio';
};
export function nativeMarkdownLink(value: string, target: ChatTarget, hostID: string, origin?: string): NativeMarkdownLink | null {
  const href = value.trim(); if (!href || /^[#?]/.test(href)) return null;
  const deepLink = parseNativeDeepLink(href);
  if (deepLink) {
    if (deepLink.type !== 'session') return null;
    const sessionId = deepLink.sessionId.trim();
    return sessionId
      ? { kind: 'session', sessionId, ...(deepLink.directory ? { directory: deepLink.directory } : {}) }
      : null;
  }
  if (/^mailto:/i.test(href)) return target.remote ? null : { kind: 'external', href };
  const http = /^https?:/i.test(href), fileURL = /^file:/i.test(href), ref = http ? null : parseFileReference(href), line = ref?.line;
  const localLoc = !http && !fileURL && line !== undefined && ref && (resourceAbsolute(ref.path) || isLikelyFileReferencePath(ref.path));
  const source = nativeAttachmentSource({ url: localLoc ? ref.path : fileURL && line !== undefined ? href.replace(/#.*$|:\d+(?:-\d+|:\d+)?$/, '') : href }, target, hostID, origin);
  if (source.kind === 'file') return { kind: 'file', path: source.path, ...(line !== undefined && line > 0 ? { line } : {}) };
  if (source.kind === 'publicMedia' || source.kind === 'inlineMedia' || source.kind === 'remoteMedia') return source;
  return target.remote || source.kind !== 'direct' ? null : !http || nativeAttachmentImage({ filename: new URL(source.src).pathname }) ? { kind: 'image', src: source.src } : { kind: 'external', href: source.src };
}
