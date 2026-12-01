import { isLikelyFileReferencePath, parseFileReference } from '../ui/src/components/chat/fileReferenceParser';
import { isMediaSource } from '../ui/src/components/chat/video';
import { contactDescriptorFrom, localAttachmentURI } from './attachments';
import { record, text, type Attachment, type ChatTarget, type Row } from './model';
import { resourcePath } from './resources-model';

export type NativeAttachmentSource = { kind: 'contact'; file: Extract<Attachment, { kind: 'contact' }> }
  | { kind: 'file'; path: string } | { kind: 'local'; uri: string } | { kind: 'direct'; src: string } | { kind: 'unavailable' };

const servePrefix = '/api/fs/serve';
const rasterMime = /^image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|heic|heif)$/i;
const rasterDataURL = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|heic|heif);base64,[A-Za-z0-9+/]+={0,2}$/i;
function decodeImagePath(path: string): string {
  try { return decodeURIComponent(path); } catch { return path; }
}

function hostMediaPath(pathname: string, query: URLSearchParams, mime: string): string | undefined {
  if (pathname !== '/api/fs/raw') return;
  const [path, ...duplicates] = query.getAll('path');
  if (path?.startsWith('/') && !duplicates.length && isMediaSource(path, mime)) return resourcePath(path);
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
  if (bytes && bytes.length <= 35 * 1024 * 1024 && rasterMime.test(bytesMime) && /^[A-Za-z0-9+/]+={0,2}$/.test(bytes)) return { kind: 'direct', src: `data:${bytesMime};base64,${bytes}` };
  const source = (text(file.uri) || text(file.url) || text(record(file.source).uri)).trim();
  if (draft && localAttachmentURI(source)) return { kind: 'local', uri: source };
  if (source.length <= 35 * 1024 * 1024 && rasterDataURL.test(source)) return { kind: 'direct', src: source };
  if (target.remote) return { kind: 'unavailable' };
  try {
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
      if (['token', 'oc_client_token', 'yuri_url_token'].some(key => url.searchParams.has(key))) return { kind: 'unavailable' };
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
  { kind: 'file'; path: string; line?: number } | { kind: 'image'; src: string } | { kind: 'external'; href: string } | null {
  const href = value.trim();
  if (target.remote || !href || /^[#?]/.test(href)) return null;
  if (/^mailto:/i.test(href)) return { kind: 'external', href };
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
  if (source.kind !== 'direct') return null;
  if (!http || nativeAttachmentImage({ filename: new URL(source.src).pathname })) return { kind: 'image', src: source.src };
  return { kind: 'external', href: source.src };
}
