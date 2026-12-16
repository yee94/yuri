import { shake } from 'radashi';
import type { RemoteRuntimeTarget } from './runtime';

export interface DesktopCodePosition {
  readonly line: number;
  readonly column: number;
}

export interface DesktopCodeRange {
  readonly start: DesktopCodePosition;
  readonly end: DesktopCodePosition;
}

export interface DesktopCodeDefinitionLocation {
  readonly path: string;
  readonly relativePath: string;
  readonly range: DesktopCodeRange;
  readonly preview?: string;
  readonly kind?: 'import' | 'definition';
}

export interface DesktopCodeDefinitionResponse {
  readonly source: 'lsp' | 'ts-service' | 'static';
  readonly symbol: string;
  readonly originRange?: DesktopCodeRange;
  readonly locations: readonly DesktopCodeDefinitionLocation[];
  readonly lspWarming?: boolean;
}

export interface DesktopCodeNavEntry {
  readonly directory: string;
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly remote?: RemoteRuntimeTarget;
}

const MAX_DIRTY_CONTENT_CHARS = 512 * 1024;
const DEFAULT_CACHE_LIMIT = 128;
const DEFAULT_CACHE_TTL_MS = 15_000;
export const DESKTOP_CODE_NAV_HOVER_DEBOUNCE_MS = 100;
export const DESKTOP_CODE_NAV_HISTORY_LIMIT = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parsePosition(raw: unknown): DesktopCodePosition | null {
  if (!isRecord(raw)) return null;
  const line = typeof raw.line === 'number' && Number.isFinite(raw.line) ? Math.max(0, Math.floor(raw.line)) : -1;
  const column =
    typeof raw.column === 'number' && Number.isFinite(raw.column) ? Math.max(0, Math.floor(raw.column)) : -1;
  if (line < 0 || column < 0) return null;
  return { line, column };
}

function parseRange(raw: unknown): DesktopCodeRange | null {
  if (!isRecord(raw)) return null;
  const start = parsePosition(raw.start);
  const end = parsePosition(raw.end);
  if (!start || !end) return null;
  return { start, end };
}

export function parseDefinitionResponse(raw: unknown): DesktopCodeDefinitionResponse | null {
  if (!isRecord(raw)) return null;
  const source = raw.source === 'lsp' || raw.source === 'ts-service' || raw.source === 'static' ? raw.source : 'static';
  const symbol = typeof raw.symbol === 'string' ? raw.symbol : '';
  const originRange = parseRange(raw.originRange) ?? undefined;
  const lspWarming = raw.lspWarming === true ? true : undefined;
  const rawLocations = Array.isArray(raw.locations) ? raw.locations : [];
  const locations: DesktopCodeDefinitionLocation[] = [];
  for (const item of rawLocations) {
    if (!isRecord(item)) continue;
    const filePath = typeof item.path === 'string' && item.path.trim() ? item.path : '';
    const range = parseRange(item.range);
    if (!filePath || !range) continue;
    const relativePath =
      typeof item.relativePath === 'string' && item.relativePath.trim() ? item.relativePath : filePath;
    const preview = typeof item.preview === 'string' && item.preview.trim() ? item.preview.trim() : undefined;
    const kind = item.kind === 'import' || item.kind === 'definition' ? item.kind : undefined;
    locations.push(shake({
      path: filePath,
      relativePath,
      range,
      preview: preview || undefined,
      kind: kind || undefined,
    }));
  }
  return shake({
    source,
    symbol,
    originRange: originRange || undefined,
    locations,
    lspWarming: lspWarming || undefined,
  });
}

/**
 * Builds the `/api/code/definition` payload.
 * Clean files omit `content` so remote Relay requests stay tiny (<200B);
 * dirty buffers include `content` up to a safe cap.
 */
export function buildDefinitionRequestPayload(input: {
  readonly directory?: string;
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly mode: 'hover' | 'jump';
  readonly dirty: boolean;
  readonly content?: string;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    path: input.path,
    line: Math.max(0, Math.floor(input.line)),
    column: Math.max(0, Math.floor(input.column)),
    mode: input.mode,
  };
  if (input.directory) payload.directory = input.directory;
  if (input.dirty && typeof input.content === 'string' && input.content.length <= MAX_DIRTY_CONTENT_CHARS) {
    payload.content = input.content;
  }
  return payload;
}

export function definitionCacheKey(input: {
  readonly connKey: string;
  readonly directory: string;
  readonly path: string;
  readonly contentRevision: number;
  readonly line: number;
  readonly column: number;
}): string {
  return `${input.connKey}\0${input.directory}\0${input.path}\0${input.contentRevision}\0${input.line}:${input.column}`;
}

export function createCodeDefinitionCache(options?: {
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
}) {
  const maxEntries = options?.maxEntries ?? DEFAULT_CACHE_LIMIT;
  const ttlMs = options?.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const now = options?.now ?? (() => Date.now());
  const entries = new Map<string, { value: DesktopCodeDefinitionResponse; expiresAt: number }>();

  return {
    get(key: string): DesktopCodeDefinitionResponse | null {
      const hit = entries.get(key);
      if (!hit) return null;
      if (hit.expiresAt <= now()) {
        entries.delete(key);
        return null;
      }
      entries.delete(key);
      entries.set(key, hit);
      return hit.value;
    },
    set(key: string, value: DesktopCodeDefinitionResponse) {
      // Do not pin warming fallback responses for the full TTL so the next request picks up LSP quickly.
      const effectiveTtl = value.lspWarming ? Math.min(ttlMs, 1500) : ttlMs;
      entries.delete(key);
      entries.set(key, { value, expiresAt: now() + effectiveTtl });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    clear() {
      entries.clear();
    },
    size: () => entries.size,
  };
}

export function sameCodeNavEntry(a: DesktopCodeNavEntry | undefined, b: DesktopCodeNavEntry | undefined): boolean {
  if (!a || !b) return false;
  return a.path === b.path && a.directory === b.directory && a.line === b.line;
}

export function pushCodeNavEntry(
  stack: readonly DesktopCodeNavEntry[],
  entry: DesktopCodeNavEntry,
  limit = DESKTOP_CODE_NAV_HISTORY_LIMIT,
): DesktopCodeNavEntry[] {
  const top = stack.at(-1);
  if (sameCodeNavEntry(top, entry)) {
    return [...stack.slice(0, -1), entry];
  }
  const next = [...stack, entry];
  return next.length > limit ? next.slice(next.length - limit) : next;
}
