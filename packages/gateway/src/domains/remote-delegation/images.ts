import { isRecord } from '../../core/values.ts';

export const imageMimes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export const maxImages = 8;
const maxImageBytes = 8 * 1024 * 1024;
// Includes Base64 expansion, the prompt, and the bound helper envelope.
export const maxDelegationBody = 12 * 1024 * 1024;
export interface InlineImage { readonly mime: string; readonly data: string }

function matchesFormat(mime: string, bytes: Buffer): boolean {
  const at = (offset: number, text: string) => bytes.toString('latin1', offset, offset + text.length) === text;
  switch (mime) {
    case 'image/png': return bytes.length >= 57 && at(0, '\x89PNG\r\n\x1a\n') && bytes.readUInt32BE(8) === 13 &&
      at(12, 'IHDR') && bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0 && at(bytes.length - 8, 'IEND');
    case 'image/jpeg': return bytes.length > 12 && at(0, '\xff\xd8\xff') && at(bytes.length - 2, '\xff\xd9');
    case 'image/gif': return bytes.length >= 26 && (at(0, 'GIF87a') || at(0, 'GIF89a')) && bytes.at(-1) === 0x3b;
    case 'image/webp': return bytes.length >= 20 && at(0, 'RIFF') && at(8, 'WEBP') && bytes.readUInt32LE(4) === bytes.length - 8 &&
      (at(12, 'VP8 ') || at(12, 'VP8L') || at(12, 'VP8X'));
    default: return false;
  }
}

/** No URLs, paths, upload handles or caller-supplied SDK file objects cross this boundary. */
export function validImages(value: unknown): value is readonly InlineImage[] {
  if (!Array.isArray(value) || value.length > maxImages) return false;
  let remaining = maxImageBytes;
  for (const image of value) {
    if (!isRecord(image) || Object.keys(image).some(key => key !== 'mime' && key !== 'data')) return false;
    const { mime, data } = image;
    if (typeof mime !== 'string' || typeof data !== 'string' || !data || data.length % 4 ||
        data.length > Math.ceil(remaining / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return false;
    const bytes = Buffer.from(data, 'base64');
    remaining -= bytes.length;
    if (remaining < 0 || !matchesFormat(mime, bytes) || bytes.toString('base64') !== data) return false;
  }
  return true;
}

export function promptFiles(images?: readonly InlineImage[]) {
  return images?.length ? { files: images.map(({ mime, data }) => ({ uri: `data:${mime};base64,${data}` })) } : {};
}

export interface ImageArtifact {
  readonly messageID: string;
  readonly fileIndex: number;
  readonly mime: string;
  readonly attachmentID?: string;
}

/** Index among file parts, independent of intervening text and tool parts. */
export function imageArtifacts(messageID: string, files: unknown): ImageArtifact[] {
  if (!Array.isArray(files)) return [];
  return files.filter(isRecord).filter(file => !file.type || file.type === 'file').flatMap((file, fileIndex) => {
    const mime = imageMimes.find(type => type === file.mime);
    if (!mime) return [];
    const attachmentID = typeof file.attachmentID === 'string' && /^[a-z0-9._-]{1,128}$/i.test(file.attachmentID) ? file.attachmentID : undefined;
    return [{ messageID, fileIndex, mime, ...(attachmentID ? { attachmentID } : {}) }];
  });
}
