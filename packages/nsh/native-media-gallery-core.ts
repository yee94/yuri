import {
  nativeAttachmentAudio,
  nativeAttachmentImage,
  nativeAttachmentName,
  nativeAttachmentSource,
  nativeAttachmentVideo,
  type NativeAttachmentSource,
} from './attachment-presentation';
import { text, type ChatTarget, type Row } from './model';
import { resourceKind, resourceName } from './resources-model';
import {
  nativeMessageBodyParts,
  type NativeBodyRow,
} from './transcript-body-model';
import {
  nativeReadImagePath,
  nativeReadImageResult,
  nativeToolDetails,
} from './transcript-tools-model';

export type SessionMediaKind = 'image' | 'video' | 'audio';

export type SessionMediaEntry = {
  /** Stable media identity within a session, matching mounted card `galleryKey`. */
  key: string;
  /** Strictly increasing chronological order across rows -> messages -> parts -> inline items. */
  order: number;
  kind: SessionMediaKind;
  label: string;
  messageID: string;
  partKey: string;
  source: NativeAttachmentSource;
  /** Non-empty direct display URL when immediately renderable without a native read. */
  directSrc?: string;
  /** Optional original file part row for attachment matching. */
  file?: Row;
  /** Optional raw href/url for link matching. */
  rawUrl?: string;
  /** Optional resolved file path for read-tool / file link matching. */
  filePath?: string;
  width?: number;
  height?: number;
};

export type ExtractedMarkdownMedia = {
  kind: SessionMediaKind;
  url: string;
  alt: string;
};

const stripQueryAndHash = (raw: string): string => {
  const cut = raw.split(/[?#]/, 1)[0] ?? raw;
  try { return decodeURIComponent(cut); } catch { return cut; }
};

export const sessionAttachmentMediaKey = (partKey: string): string => `att:${partKey}`;
export const sessionMarkdownMediaKey = (partKey: string, url: string, index: number): string => `md:${partKey}:${index}:${url}`;
const sessionReadImageMediaKey = (partKey: string): string => `read:${partKey}`;

/**
 * Computes a globally monotonic gallery order for a mounted item inside a session transcript.
 * Matches `collectSessionMediaEntries` so mounted cards and off-screen catalog items interleave
 * in exact chronological order.
 */
export function sessionGalleryOrder(rowIndex: number, messageIndex: number, partIndex: number, subIndex = 0): number {
  const r = Math.max(0, Math.floor(rowIndex));
  const m = Math.max(0, Math.floor(messageIndex));
  const p = Math.max(0, Math.floor(partIndex));
  const s = Math.max(0, Math.floor(subIndex));
  return r * 1_000_000 + m * 10_000 + p * 100 + s;
}

/**
 * Strips fenced code blocks and inline code spans while preserving string length indices
 * so Markdown image (`![alt](url)`) and video link (`[label](clip.mp4)`) extraction never
 * picks up examples inside code blocks.
 */
function maskMarkdownCode(markdown: string): string {
  // Mask fenced blocks ```...``` or ~~~...~~~
  let masked = markdown.replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\2[ \t]*(?=\n|$)|$)/g, match =>
    match.replace(/[^\n]/g, ' '),
  );
  // Mask inline code spans `...`
  masked = masked.replace(/(`+)([\s\S]*?)\1/g, match => match.replace(/[^\n]/g, ' '));
  return masked;
}

/**
 * Extracts Markdown images (`![alt](url)`) and video links (`[label](url)`) in document order.
 */
export function extractMarkdownMediaFromText(markdown: string): ExtractedMarkdownMedia[] {
  if (!markdown || (!markdown.includes('](') && !/<img\s/i.test(markdown))) return [];
  const masked = maskMarkdownCode(markdown);
  const results: ExtractedMarkdownMedia[] = [];
  const re = /(!)?\[([^\]]*)\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)|<img\s(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(masked)) !== null) {
    if (match[0][0] === '<') {
      if (masked[match.index - 1] === '\\') continue;
      let url = '', alt = '';
      for (const attr of match[0].matchAll(/\s+([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
        const name = attr[1]!.toLowerCase();
        const value = (attr[2] ?? attr[3] ?? attr[4] ?? '').trim();
        if (name === 'src') url = value;
        if (name === 'alt') alt = value;
      }
      if (url && !/^[#?]/.test(url)) results.push({ kind: 'image', url, alt });
      continue;
    }
    const isImageSyntax = match[1] === '!';
    const alt = (match[2] ?? '').trim();
    const url = (match[3] ?? match[4] ?? '').trim();
    if (!url || /^[#?]/.test(url)) continue;
    if (isImageSyntax) {
      results.push({ kind: 'image', url, alt });
      continue;
    }
    const cleanPath = stripQueryAndHash(url);
    const kind = resourceKind(cleanPath, '');
    if (kind === 'video') {
      results.push({ kind: 'video', url, alt: alt || cleanPath.split('/').pop() || 'video' });
    } else if (kind === 'audio') {
      results.push({ kind: 'audio', url, alt: alt || cleanPath.split('/').pop() || 'audio' });
    }
  }
  return results;
}

function directUrlForSource(source: NativeAttachmentSource, kind: SessionMediaKind): string | undefined {
  if (source.kind === 'direct') return source.src;
  if ((kind === 'video' || kind === 'audio') && source.kind === 'publicMedia') return source.url;
  if ((kind === 'video' || kind === 'audio') && source.kind === 'inlineMedia') return `data:${source.mime};base64,${source.data}`;
  return undefined;
}

function filePathForSource(source: NativeAttachmentSource): string | undefined {
  if (source.kind === 'file') return source.path;
  if (source.kind === 'remoteMedia') return source.path;
  return undefined;
}

/**
 * Builds the authoritative chronological media catalog (images + videos) across every message
 * in a session transcript. Off-screen virtualized messages stay navigable alongside mounted rows.
 */
export function collectSessionMediaEntries(
  rows: readonly NativeBodyRow[],
  target: ChatTarget,
  hostID: string,
  origin = '',
): SessionMediaEntry[] {
  const entries: SessionMediaEntry[] = [];
  const seenKeys = new Set<string>();

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex]!;
    for (let msgIndex = 0; msgIndex < row.messages.length; msgIndex += 1) {
      const message = row.messages[msgIndex]!;
      const parts = nativeMessageBodyParts(message);

      for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
        const part = parts[partIndex]!;
        const raw = part.source;
        const type = text(raw.type);

        if (type === 'file') {
          const isImg = nativeAttachmentImage(raw);
          const isVid = !isImg && nativeAttachmentVideo(raw);
          const isAud = !isImg && !isVid && nativeAttachmentAudio(raw);
          if (!isImg && !isVid && !isAud) continue;
          const kind: SessionMediaKind = isImg ? 'image' : isVid ? 'video' : 'audio';
          const source = nativeAttachmentSource(raw, target, hostID, origin, false);
          if (source.kind === 'unavailable' || source.kind === 'local') continue;
          const key = sessionAttachmentMediaKey(part.key);
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          entries.push({
            key,
            order: sessionGalleryOrder(rowIndex, msgIndex, partIndex, 0),
            kind,
            label: nativeAttachmentName(raw) || (source.kind === 'file' ? resourceName(source.path) : ''),
            messageID: message.id,
            partKey: part.key,
            source,
            directSrc: directUrlForSource(source, kind),
            file: raw,
            rawUrl: text(raw.url) || text(raw.uri) || undefined,
            filePath: filePathForSource(source),
            width: typeof raw.width === 'number' && raw.width > 0 ? raw.width : undefined,
            height: typeof raw.height === 'number' && raw.height > 0 ? raw.height : undefined,
          });
          continue;
        }

        if (type === 'text' || type === 'reasoning') {
          const body = text(raw.text);
          const found = extractMarkdownMediaFromText(body);
          for (let subIndex = 0; subIndex < found.length; subIndex += 1) {
            const media = found[subIndex]!;
            const syntheticFile: Row = {
              type: 'file',
              url: media.url,
              filename: media.alt,
              ...(media.kind === 'image' ? { mime: 'image/*' } : {}),
            };
            const source = nativeAttachmentSource(syntheticFile, target, hostID, origin, false);
            if (source.kind === 'unavailable' || source.kind === 'local') continue;
            const key = sessionMarkdownMediaKey(part.key, media.url, subIndex);
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            const fallbackLabel = source.kind === 'file'
              ? resourceName(source.path)
              : stripQueryAndHash(media.url).split('/').pop() || '';
            entries.push({
              key,
              order: sessionGalleryOrder(rowIndex, msgIndex, partIndex, subIndex),
              kind: media.kind,
              label: media.alt || fallbackLabel,
              messageID: message.id,
              partKey: part.key,
              source,
              directSrc: directUrlForSource(source, media.kind),
              rawUrl: media.url,
              filePath: filePathForSource(source),
            });
          }
          continue;
        }

        if (type === 'tool') {
          const details = nativeToolDetails(raw);
          if (details.name !== 'read' || details.status !== 'completed') continue;
          const imgPath = nativeReadImagePath(details.path, target.directory);
          if (!imgPath) continue;
          const embedded = nativeReadImageResult(raw, target);
          const source: NativeAttachmentSource = embedded
            ? { kind: 'direct', src: embedded }
            : target.remote
              ? nativeAttachmentSource({ url: imgPath, mime: 'image/*' }, target, hostID, origin)
              : { kind: 'file', path: imgPath };
          if (source.kind === 'unavailable') continue;
          const key = sessionReadImageMediaKey(part.key);
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          entries.push({
            key,
            order: sessionGalleryOrder(rowIndex, msgIndex, partIndex, 0),
            kind: 'image',
            label: resourceName(imgPath),
            messageID: message.id,
            partKey: part.key,
            source,
            directSrc: embedded,
            filePath: imgPath,
          });
        }
      }
    }
  }

  return entries;
}

export type MountedGalleryLike = {
  key?: string;
  order: number;
  eligible: () => boolean;
};

export type MergedSessionGallerySlot<TMounted extends MountedGalleryLike> =
  | { kind: 'mounted'; key?: string; order: number; mounted: TMounted; catalog?: SessionMediaEntry }
  | { kind: 'catalog'; key: string; order: number; catalog: SessionMediaEntry };

/**
 * Merges the authoritative session media catalog with live mounted gallery sources.
 * Mounted sources override matching catalog entries (preserving decoded thumbnails, leases,
 * and `measure()` frames) while unmounted/off-screen messages and videos stay in exact order.
 */
export function mergeSessionGallerySlots<TMounted extends MountedGalleryLike>(
  catalog: readonly SessionMediaEntry[],
  mountedSources: Iterable<TMounted>,
): MergedSessionGallerySlot<TMounted>[] {
  const mountedByKey = new Map<string, TMounted>();
  const keylessMounted: TMounted[] = [];

  for (const src of mountedSources) {
    if (!src.eligible()) continue;
    if (src.key) {
      mountedByKey.set(src.key, src);
    } else {
      keylessMounted.push(src);
    }
  }

  const slots: MergedSessionGallerySlot<TMounted>[] = [];
  const consumedKeys = new Set<string>();

  for (const entry of catalog) {
    const live = mountedByKey.get(entry.key);
    if (live) {
      consumedKeys.add(entry.key);
      slots.push({ kind: 'mounted', key: entry.key, order: entry.order, mounted: live, catalog: entry });
    } else {
      slots.push({ kind: 'catalog', key: entry.key, order: entry.order, catalog: entry });
    }
  }

  // Include mounted sources not present in the static catalog (e.g., Mermaid diagrams, newly streamed rows).
  for (const [key, live] of mountedByKey.entries()) {
    if (!consumedKeys.has(key)) {
      slots.push({ kind: 'mounted', key, order: live.order, mounted: live });
    }
  }
  for (const live of keylessMounted) {
    slots.push({ kind: 'mounted', order: live.order, mounted: live });
  }

  slots.sort((a, b) => a.order - b.order);
  return slots;
}

/** Finds a catalog entry matching a clicked attachment file or raw URL/path. */
export function findSessionMediaIndex(
  entries: readonly SessionMediaEntry[],
  match: { key?: string; filePath?: string; rawUrl?: string; file?: Row },
): number {
  if (match.key) {
    const exact = entries.findIndex(e => e.key === match.key);
    if (exact >= 0) return exact;
  }
  if (match.file) {
    const byRef = entries.findIndex(e => e.file === match.file);
    if (byRef >= 0) return byRef;
    const targetUrl = text(match.file.url) || text(match.file.uri);
    if (targetUrl) {
      const byFileUrl = entries.findIndex(e => e.rawUrl === targetUrl || e.directSrc === targetUrl);
      if (byFileUrl >= 0) return byFileUrl;
    }
    const targetName = nativeAttachmentName(match.file);
    if (targetName) {
      const byName = entries.findIndex(e => e.label === targetName && e.file !== undefined);
      if (byName >= 0) return byName;
    }
  }
  if (match.filePath) {
    const byPath = entries.findIndex(e => e.filePath === match.filePath);
    if (byPath >= 0) return byPath;
  }
  if (match.rawUrl) {
    const byUrl = entries.findIndex(e => e.rawUrl === match.rawUrl || e.directSrc === match.rawUrl);
    if (byUrl >= 0) return byUrl;
  }
  return -1;
}
