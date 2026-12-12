import type { NativeAttachmentSource } from './attachment-presentation';
import { resourceKind, type ResourceContent } from './resources-model';
import type { RuntimeScope } from './runtime-scope';

export type NativeMediaSaveStatus = 'idle' | 'saving' | 'saved' | 'error';
export type NativeMediaSaveProgress = number | null;
export type NativeMediaSaveResult = 'saved' | 'cancelled';

export type NativeMediaSaveSignal = {
  readonly aborted: boolean;
  onAbort: (listener: () => void) => () => void;
};

export type NativeMediaSaveContext = {
  onProgress: (percent: NativeMediaSaveProgress) => void;
  signal: NativeMediaSaveSignal;
};

export type NativeMediaSaveHandler = (context: NativeMediaSaveContext) => Promise<NativeMediaSaveResult>;

export type ResourceProgressEvent = {
  requestId?: string;
  lease?: string;
  phase?: 'read' | 'download' | 'save';
  received?: number;
  total?: number | null;
  percent: number | null;
};

export const MEDIA_SAVE_RING_RADIUS = 9;
export const MEDIA_SAVE_RING_CIRCUMFERENCE = 2 * Math.PI * MEDIA_SAVE_RING_RADIUS;
const INDETERMINATE_RING_RATIO = 0.25;

export function clampSavePercent(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

/**
 * Generates the circular download progress SVG data URI matching WebView's MediaSaveButton:
 * dim full track (`opacity="0.25"`) + solid arc sweeping clockwise from 12 o'clock.
 * When `percent` is `null` (indeterminate), draws a 25% arc intended to be spun by the caller.
 */
export function mediaSaveProgressRingSvgDataUri(
  percent: NativeMediaSaveProgress,
  color = '#ffffff',
  size = 16,
): string {
  const clamped = clampSavePercent(percent);
  const ratio = clamped === null ? INDETERMINATE_RING_RATIO : clamped / 100;
  const dash = Number((MEDIA_SAVE_RING_CIRCUMFERENCE * ratio).toFixed(3));
  const full = Number(MEDIA_SAVE_RING_CIRCUMFERENCE.toFixed(3));
  const arc = ratio > 0
    ? `<circle cx="12" cy="12" r="${MEDIA_SAVE_RING_RADIUS}" stroke-linecap="round" stroke-dasharray="${dash} ${full}" transform="rotate(-90 12 12)" />`
    : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2.5"><circle cx="12" cy="12" r="${MEDIA_SAVE_RING_RADIUS}" opacity="0.25" />${arc}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function parseResourceProgressEvent(payload: unknown): ResourceProgressEvent | null {
  if (!payload || typeof payload !== 'object') return null;
  const row = payload as Record<string, unknown>;
  const requestId = typeof row.requestId === 'string' && row.requestId ? row.requestId : undefined;
  const lease = typeof row.lease === 'string' && row.lease ? row.lease : undefined;
  if (!requestId && !lease) return null;
  const phase = row.phase === 'read' || row.phase === 'download' || row.phase === 'save' ? row.phase : undefined;
  const received = typeof row.received === 'number' && Number.isFinite(row.received) && row.received >= 0 ? row.received : undefined;
  const total = typeof row.total === 'number' && Number.isFinite(row.total) && row.total > 0 ? row.total : null;
  let percent = clampSavePercent(typeof row.percent === 'number' ? row.percent : null);
  if (percent === null && received !== undefined && total !== null) {
    percent = clampSavePercent((received / total) * 100);
  }
  return { requestId, lease, phase, received, total, percent };
}

export function createSaveAbortController(): { signal: NativeMediaSaveSignal; abort: () => void } {
  let aborted = false;
  const listeners = new Set<() => void>();
  const signal: NativeMediaSaveSignal = {
    get aborted() {
      return aborted;
    },
    onAbort(listener) {
      if (aborted) {
        listener();
        return () => {};
      }
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  const abort = () => {
    if (aborted) return;
    aborted = true;
    for (const listener of [...listeners]) {
      listeners.delete(listener);
      try { listener(); } catch { /* ignore listener errors during abort */ }
    }
  };
  return { signal, abort };
}

const TOKEN_QUERY_KEYS = new Set(['token', 'oc_client_token', 'yuri_url_token']);
const INLINE_MEDIA_MIME = /^(?:image|video|audio)\/[a-z\d][a-z\d.+-]*$/i;
const BASE64_BODY = /^[A-Za-z0-9+/]+={0,2}$/;

function extensionForMime(mime: string, fallbackKind: 'image' | 'video' | 'audio'): string {
  const norm = mime.toLowerCase().split(';', 1)[0]?.trim() || '';
  if (norm === 'image/jpeg' || norm === 'image/jpg') return 'jpg';
  if (norm === 'image/png') return 'png';
  if (norm === 'image/webp') return 'webp';
  if (norm === 'image/gif') return 'gif';
  if (norm === 'image/svg+xml') return 'svg';
  if (norm === 'image/heic') return 'heic';
  if (norm === 'image/heif') return 'heif';
  if (norm === 'video/quicktime') return 'mov';
  if (norm === 'video/mp4') return 'mp4';
  if (norm === 'video/webm') return 'webm';
  if (norm === 'audio/mpeg' || norm === 'audio/mp3') return 'mp3';
  if (norm === 'audio/mp4' || norm === 'audio/x-m4a') return 'm4a';
  if (norm === 'audio/wav' || norm === 'audio/x-wav') return 'wav';
  if (norm === 'audio/flac') return 'flac';
  if (norm === 'audio/ogg') return 'oga';
  const sub = norm.split('/')[1]?.replace(/^x-/, '');
  if (sub && /^[a-z0-9.+-]+$/i.test(sub)) return sub;
  return fallbackKind === 'video' ? 'mp4' : fallbackKind === 'audio' ? 'mp3' : 'png';
}

function sanitizeMediaFilename(label: string | undefined, mime: string, kind: 'image' | 'video' | 'audio'): string {
  const fallback = `${kind}.${extensionForMime(mime, kind)}`;
  const raw = (label || '').trim().split(/[/\\]/).pop() || '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').replace(/^\.+/, '').slice(0, 120).trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  if (!/\.[a-z0-9]{1,8}$/i.test(cleaned)) {
    return `${cleaned}.${extensionForMime(mime, kind)}`;
  }
  return cleaned;
}

/**
 * Converts a direct URL (`https://...` or `data:<mime>;base64,...`) into a native `resources.read`
 * source payload (`publicMedia` or `inlineMedia`) so images, videos, and audio can all download
 * through the same scoped native resource pipeline.
 */
export function directMediaResourceSource(
  src: string,
  label?: string,
  kind: 'image' | 'video' | 'audio' = 'image',
): { kind: 'inlineMedia'; name: string; mime: string; data: string } | { kind: 'publicMedia'; name: string; mime: string; url: string } | null {
  const trimmed = src.trim();
  if (!trimmed) return null;

  if (/^data:/i.test(trimmed)) {
    const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(trimmed);
    if (!match) return null;
    const mime = match[1]!.toLowerCase().trim();
    const data = match[2]!.replace(/\s+/g, '');
    if (!INLINE_MEDIA_MIME.test(mime) || !data || !BASE64_BODY.test(data)) return null;
    const resolvedKind = mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : 'image';
    return {
      kind: 'inlineMedia',
      name: sanitizeMediaFilename(label, mime, resolvedKind),
      mime,
      data,
    };
  }

  if (/^https?:/i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password || !parsed.host) return null;
      for (const key of parsed.searchParams.keys()) {
        if (TOKEN_QUERY_KEYS.has(key.toLowerCase())) return null;
      }
      const pathname = decodeURIComponent(parsed.pathname);
      const fromUrl = pathname.split('/').pop() || '';
      const detected = resourceKind(fromUrl || label || '', '');
      const effectiveKind = detected === 'video' || detected === 'audio' ? detected : kind;
      const mime = effectiveKind === 'video'
        ? (detected === 'video' ? '' : 'video/mp4')
        : effectiveKind === 'audio'
          ? (detected === 'audio' ? '' : 'audio/mpeg')
          : (detected === 'image' || detected === 'svg' ? '' : 'image/png');
      const name = sanitizeMediaFilename(label || fromUrl, mime, effectiveKind);
      return { kind: 'publicMedia', name, mime, url: parsed.href };
    } catch {
      return null;
    }
  }

  return null;
}

export type NativeResourceSaveCall = <T = unknown>(
  name: string,
  body?: Record<string, unknown>,
  options?: { timeout: number },
) => Promise<T>;

export type RunNativeMediaSaveOptions = {
  call: NativeResourceSaveCall;
  onEvent?: (event: string, listener: (payload: unknown) => void) => () => void;
  generateId: () => string;
  scope?: RuntimeScope | null;
  /** Existing held lease (owned by caller; never released by save). */
  lease?: string;
  /** Source to read when no held lease is available yet. */
  source?: NativeAttachmentSource;
  /** Direct URL (`https://...` or `data:...`) fallback when `source` is `direct` or omitted. */
  directSrc?: string;
  label?: string;
  kind?: 'image' | 'video' | 'audio';
  /** Optional fallback when an older native shell rejects direct public image reads. */
  openExternalUrl?: (url: string) => Promise<boolean>;
  context: NativeMediaSaveContext;
};

function buildReadPayload(
  source: NativeAttachmentSource | undefined,
  directSrc: string | undefined,
  label: string | undefined,
  kind: 'image' | 'video' | 'audio',
  scope: RuntimeScope,
  requestId: string,
): Record<string, unknown> | null {
  if (source) {
    if (source.kind === 'file') {
      return { path: source.path, requestId, expectedHost: scope };
    }
    if (source.kind === 'contact') {
      const f = source.file;
      return {
        source: {
          kind: 'contact',
          assistantID: f.assistantID,
          descriptor: {
            type: 'file',
            attachmentID: f.attachmentID,
            sha256: f.sha256,
            size: f.size,
            mime: f.mime,
            ...(f.filename === undefined ? {} : { filename: f.filename }),
            ...(f.generation === undefined ? {} : { generation: f.generation }),
          },
        },
        requestId,
        expectedHost: scope,
      };
    }
    if (source.kind === 'inlineMedia' || source.kind === 'publicMedia' || source.kind === 'remoteMedia') {
      return { source, requestId, expectedHost: scope };
    }
    if (source.kind === 'direct') {
      const mediaSource = directMediaResourceSource(source.src, label, kind);
      return mediaSource ? { source: mediaSource, requestId, expectedHost: scope } : null;
    }
    return null;
  }
  if (directSrc) {
    const mediaSource = directMediaResourceSource(directSrc, label, kind);
    return mediaSource ? { source: mediaSource, requestId, expectedHost: scope } : null;
  }
  return null;
}

/**
 * Executes a scoped native media download + system save flow with progress reporting,
 * duplicate/abort protection, and guaranteed temporary-lease cleanup.
 */
export async function runNativeMediaSave(options: RunNativeMediaSaveOptions): Promise<NativeMediaSaveResult> {
  const { call, onEvent, generateId, scope, context } = options;
  const kind = options.kind ?? 'image';
  const { signal, onProgress } = context;
  if (signal.aborted) return 'cancelled';

  let activeRequestId: string | undefined;
  let activeLease: string | undefined = options.lease || undefined;
  let ownsLease = false;
  let lastPercent: NativeMediaSaveProgress = undefined as unknown as NativeMediaSaveProgress;

  const emitProgress = (next: NativeMediaSaveProgress) => {
    if (signal.aborted) return;
    const normalized = next === null ? null : clampSavePercent(next);
    if (normalized === lastPercent) return;
    lastPercent = normalized;
    onProgress(normalized);
  };

  // Start in indeterminate ring state until native reports byte totals.
  emitProgress(null);

  const unsubscribeProgress = onEvent?.('resources.progress', raw => {
    const ev = parseResourceProgressEvent(raw);
    if (!ev) return;
    const matchesReq = !!activeRequestId && ev.requestId === activeRequestId;
    const matchesLease = !!activeLease && ev.lease === activeLease;
    if (!matchesReq && !matchesLease) return;
    emitProgress(ev.percent);
  });

  const unsubscribeAbort = signal.onAbort(() => {
    const reqId = activeRequestId;
    if (reqId) {
      activeRequestId = undefined;
      void call('resources.cancel', { requestId: reqId }).catch(() => {});
    }
    const lease = activeLease;
    if (lease) {
      void call('resources.close', { lease }).catch(() => {});
    }
  });

  try {
    if (!activeLease) {
      if (!scope) {
        const directUrl = options.source?.kind === 'direct' ? options.source.src : options.directSrc;
        if (directUrl && /^https?:/i.test(directUrl) && options.openExternalUrl) {
          const opened = await options.openExternalUrl(directUrl);
          if (opened) return 'cancelled';
        }
        throw new Error('save_scope_unavailable');
      }
      const reqId = generateId();
      const payload = buildReadPayload(options.source, options.directSrc, options.label, kind, scope, reqId);
      if (!payload) {
        throw new Error('save_source_unavailable');
      }
      activeRequestId = reqId;
      let content: ResourceContent;
      try {
        content = await call<ResourceContent>('resources.read', payload, { timeout: 0 });
      } catch (err) {
        if (signal.aborted) return 'cancelled';
        // Compatibility fallback for older native shells that predate direct public image reads.
        const directUrl = options.source?.kind === 'direct'
          ? options.source.src
          : options.source?.kind === 'publicMedia'
            ? options.source.url
            : options.directSrc;
        if (kind === 'image' && directUrl && /^https?:/i.test(directUrl) && options.openExternalUrl) {
          const opened = await options.openExternalUrl(directUrl).catch(() => false);
          if (opened) return 'cancelled';
        }
        throw err;
      } finally {
        if (activeRequestId === reqId) activeRequestId = undefined;
      }
      if (signal.aborted) {
        if (content?.lease) {
          void call('resources.close', { lease: content.lease })
            .catch(() => {})
            .then(() => call('resources.release', { lease: content.lease }))
            .catch(() => {});
        }
        return 'cancelled';
      }
      if (!content?.lease) throw new Error('save_lease_missing');
      activeLease = content.lease;
      ownsLease = true;
    }

    if (signal.aborted) return 'cancelled';
    const result = await call<{ completed?: boolean } | null>(
      'resources.present',
      { lease: activeLease, action: 'save' },
      { timeout: 0 },
    );
    if (signal.aborted) return 'cancelled';
    if (result && result.completed === false) return 'cancelled';
    emitProgress(100);
    return 'saved';
  } finally {
    unsubscribeProgress?.();
    unsubscribeAbort();
    if (ownsLease && activeLease) {
      const leaseToRelease = activeLease;
      activeLease = undefined;
      await call('resources.close', { lease: leaseToRelease }).catch(() => {});
      await call('resources.release', { lease: leaseToRelease }).catch(() => {});
    }
  }
}
