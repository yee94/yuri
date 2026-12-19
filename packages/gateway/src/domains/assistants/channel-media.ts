import path from 'node:path';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 20_000;
const MARKDOWN_IMAGE = /!\[[^\]]*\]\(<?(https?:\/\/[^\s)>]+)>?(?:\s+["'][^)]*["'])?\)/g;

export interface ChannelMarkdownImage {
  readonly url: string;
  readonly start: number;
  readonly end: number;
}

export interface DownloadedChannelImage {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly filename: string;
}

export function findMarkdownImages(value: string): ChannelMarkdownImage[] {
  const result: ChannelMarkdownImage[] = [];
  for (const match of value.matchAll(MARKDOWN_IMAGE)) {
    if (match.index === undefined || !match[1]) continue;
    result.push({ url: match[1], start: match.index, end: match.index + match[0].length });
  }
  return result;
}

export function stripMarkdownImages(value: string, images: ReadonlyArray<ChannelMarkdownImage>): string {
  let result = value;
  for (let index = images.length - 1; index >= 0; index -= 1) {
    const image = images[index]!;
    result = `${result.slice(0, image.start)}${result.slice(image.end)}`;
  }
  return result.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const filenameFromUrl = (url: URL, mimeType: string) => {
  const candidate = path.posix.basename(url.pathname).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 160);
  if (candidate && candidate !== '.' && candidate !== '..') return candidate;
  const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType.split('/')[1] || 'img';
  return `image.${extension}`;
};

const imageMime = (value: string | null, url: URL) => {
  const mime = value?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (mime.startsWith('image/')) return mime;
  const extension = path.posix.extname(url.pathname).toLowerCase();
  return extension === '.jpg' || extension === '.jpeg'
    ? 'image/jpeg'
    : extension === '.png'
      ? 'image/png'
      : extension === '.gif'
        ? 'image/gif'
        : extension === '.webp'
          ? 'image/webp'
          : extension === '.bmp'
            ? 'image/bmp'
            : 'image/png';
};

export async function downloadChannelImage(urlValue: string, fetchImpl: typeof fetch = fetch): Promise<DownloadedChannelImage> {
  const url = new URL(urlValue);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) {
    throw new Error('channel_image_url_rejected');
  }
  const response = await fetchImpl(url.href, {
    redirect: 'error',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error('channel_image_download_failed');
  const mimeType = imageMime(response.headers.get('content-type'), url);
  if (!mimeType.startsWith('image/')) throw new Error('channel_image_mime_rejected');
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) throw new Error('channel_image_too_large');

  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > MAX_IMAGE_BYTES) {
          await reader.cancel();
          throw new Error('channel_image_too_large');
        }
        chunks.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error('channel_image_too_large');
    chunks.push(bytes);
    size = bytes.byteLength;
  }
  if (!size) throw new Error('channel_image_empty');
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, mimeType, filename: filenameFromUrl(url, mimeType) };
}
