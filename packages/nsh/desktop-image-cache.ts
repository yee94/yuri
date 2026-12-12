import { DualLimitLru } from '../ui/src/lib/dualLimitLru';
import type { NativeAttachmentSource } from './attachment-presentation';
import type { ResourceContent } from './resources-model';
import type { RuntimeScope } from './runtime-scope';

/** Mirrors Electron `BUFFERED_IMAGE_TTL_MS` (5 min) for mutable workspace images. */
export const DESKTOP_IMAGE_FRESH_TTL_MS = 5 * 60_000;
const THUMBNAIL_MAX_ENTRIES = 128;
const THUMBNAIL_MAX_BYTES = 64 * 1024 * 1024;
const THUMBNAIL_MAX_ITEM_BYTES = 16 * 1024 * 1024;
const LOADED_SRC_MAX_ENTRIES = 256;

export type CachedDesktopDisplayImage = {
  kind: 'image' | 'svg';
  preview: ResourceContent['preview'];
  thumbnail: string;
  size: number;
  width?: number;
  height?: number;
  stat?: ResourceContent['stat'];
  immutable: boolean;
  cachedAt: number;
};

export type DesktopImageCacheHit = {
  content: ResourceContent;
  fresh: boolean;
  immutable: boolean;
};

const thumbnailCache = new DualLimitLru<string, CachedDesktopDisplayImage>({
  maxEntries: THUMBNAIL_MAX_ENTRIES,
  maxBytes: THUMBNAIL_MAX_BYTES,
});

const loadedSrcCache = new Map<string, { width: number; height: number } | null>();

function scopeCacheKey(scope: RuntimeScope | null | undefined, sourceKey: string | null): string | null {
  if (!scope || !scope.hostID || !scope.lease || !sourceKey) return null;
  return JSON.stringify([scope.hostID, scope.lease, sourceKey]);
}

/** Matches Rust / iOS / Android `ResourceBridge`: prompt attachment files and contact attachments are content-immutable. */
export function isImmutableDesktopImageSource(source: NativeAttachmentSource): boolean {
  if (source.kind === 'contact') return true;
  if (source.kind !== 'file') return false;
  const parts = source.path.split('/').filter(Boolean);
  let hasPromptAttachments = false;
  for (const part of parts) {
    if (part.startsWith('yuri-prompt-')) return true;
    if (part === 'prompt-attachments') hasPromptAttachments = true;
  }
  return hasPromptAttachments && parts.length >= 3;
}

export function getDesktopImageThumbnail(
  scope: RuntimeScope | null | undefined,
  sourceKey: string | null,
  now = Date.now(),
): DesktopImageCacheHit | null {
  const key = scopeCacheKey(scope, sourceKey);
  if (!key) return null;
  const hit = thumbnailCache.get(key);
  if (!hit) return null;
  const fresh = hit.immutable || now - hit.cachedAt < DESKTOP_IMAGE_FRESH_TTL_MS;
  return {
    fresh,
    immutable: hit.immutable,
    content: {
      kind: hit.kind,
      preview: hit.preview,
      lease: '',
      size: hit.size,
      thumbnail: hit.thumbnail,
      ...(hit.width !== undefined ? { width: hit.width } : {}),
      ...(hit.height !== undefined ? { height: hit.height } : {}),
      ...(hit.stat !== undefined ? { stat: hit.stat } : {}),
    },
  };
}

export function setDesktopImageThumbnail(
  scope: RuntimeScope | null | undefined,
  sourceKey: string | null,
  content: ResourceContent,
  immutable: boolean,
  now = Date.now(),
): void {
  const key = scopeCacheKey(scope, sourceKey);
  if (!key) return;
  if ((content.kind !== 'image' && content.kind !== 'svg') || !content.thumbnail) return;
  const approxBytes = content.thumbnail.length * 2 + key.length * 2;
  if (approxBytes <= 0 || approxBytes > THUMBNAIL_MAX_ITEM_BYTES) return;
  thumbnailCache.set(
    key,
    {
      kind: content.kind,
      preview: content.preview,
      thumbnail: content.thumbnail,
      size: content.size,
      width: content.width,
      height: content.height,
      stat: content.stat,
      immutable,
      cachedAt: now,
    },
    approxBytes,
  );
}

function fnv1a32(value: string, start: number, end: number): string {
  let hash = 0x811c9dc5;
  for (let i = start; i < end; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Compact lookup key that avoids retaining duplicate multi-MB `data:` strings in the loaded-src index. */
export function desktopImageSrcKey(src: string): string | null {
  if (!src) return null;
  if (src.length <= 256) return src;
  const len = src.length;
  const mid = Math.floor(len / 2);
  const sample = 96;
  return `lg:${len}:${fnv1a32(src, 0, Math.min(len, sample))}:${fnv1a32(src, Math.max(0, mid - 48), Math.min(len, mid + 48))}:${fnv1a32(src, Math.max(0, len - sample), len)}`;
}

export function hasDesktopLoadedImage(src: string): boolean {
  const key = desktopImageSrcKey(src);
  if (!key || !loadedSrcCache.has(key)) return false;
  const value = loadedSrcCache.get(key) ?? null;
  loadedSrcCache.delete(key);
  loadedSrcCache.set(key, value);
  return true;
}

export function getDesktopLoadedImageSize(src: string): { width: number; height: number } | null {
  const key = desktopImageSrcKey(src);
  if (!key || !loadedSrcCache.has(key)) return null;
  const value = loadedSrcCache.get(key) ?? null;
  loadedSrcCache.delete(key);
  loadedSrcCache.set(key, value);
  return value;
}

export function markDesktopImageLoaded(src: string, size?: { width: number; height: number } | null): void {
  const key = desktopImageSrcKey(src);
  if (!key) return;
  const normalized = size && size.width > 0 && size.height > 0 ? { width: size.width, height: size.height } : null;
  if (loadedSrcCache.has(key)) loadedSrcCache.delete(key);
  loadedSrcCache.set(key, normalized);
  while (loadedSrcCache.size > LOADED_SRC_MAX_ENTRIES) {
    const oldest = loadedSrcCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    loadedSrcCache.delete(oldest);
  }
}

export function forgetDesktopImageLoaded(src: string): void {
  const key = desktopImageSrcKey(src);
  if (!key) return;
  loadedSrcCache.delete(key);
}

export function clearDesktopImageCache(): void {
  thumbnailCache.clear();
  loadedSrcCache.clear();
}
