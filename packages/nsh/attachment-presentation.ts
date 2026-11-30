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
    if (source.startsWith('/') && !source.startsWith('//')) return { kind: 'file', path: resourcePath(decodeImagePath(source.split(/[?#]/, 1)[0]!)) };
    if (/^https?:/i.test(source)) {
      const url = new URL(source);
      if (url.username || url.password) return { kind: 'unavailable' };
      if (origin && url.origin === new URL(origin).origin) {
        if (url.pathname.startsWith(`${servePrefix}/`)) return { kind: 'file', path: resourcePath(decodeImagePath(url.pathname.slice(servePrefix.length))) };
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
