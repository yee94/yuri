import { describe, expect, it } from 'vitest';
import {
  buildDefinitionRequestPayload,
  createCodeDefinitionCache,
  definitionCacheKey,
  parseDefinitionResponse,
  pushCodeNavEntry,
  sameCodeNavEntry,
  type DesktopCodeNavEntry,
} from './desktop-code-navigation';

describe('desktop-code-navigation', () => {
  it('omits content on clean buffers to keep Relay payloads small and includes content when dirty', () => {
    const clean = buildDefinitionRequestPayload({
      directory: '/repo',
      path: '/repo/src/a.ts',
      line: 10,
      column: 4,
      mode: 'hover',
      dirty: false,
      content: 'const x = 1;',
    });
    expect(clean).toEqual({
      directory: '/repo',
      path: '/repo/src/a.ts',
      line: 10,
      column: 4,
      mode: 'hover',
    });
    expect('content' in clean).toBe(false);

    const dirty = buildDefinitionRequestPayload({
      directory: '/repo',
      path: '/repo/src/a.ts',
      line: 10,
      column: 4,
      mode: 'jump',
      dirty: true,
      content: 'const x = 2;',
    });
    expect(dirty.content).toBe('const x = 2;');
  });

  it('parses valid definition responses and discards malformed locations', () => {
    const parsed = parseDefinitionResponse({
      source: 'lsp',
      symbol: 'computeTotal',
      originRange: { start: { line: 4, column: 2 }, end: { line: 4, column: 14 } },
      locations: [
        {
          path: '/repo/src/math.ts',
          relativePath: 'src/math.ts',
          range: { start: { line: 10, column: 16 }, end: { line: 10, column: 28 } },
          preview: 'export function computeTotal()',
          kind: 'definition',
        },
        { path: '', range: { start: { line: 0, column: 0 }, end: { line: 0, column: 1 } } },
        { path: '/repo/bad.ts', range: null },
      ],
    });

    expect(parsed).toEqual({
      source: 'lsp',
      symbol: 'computeTotal',
      originRange: { start: { line: 4, column: 2 }, end: { line: 4, column: 14 } },
      locations: [
        {
          path: '/repo/src/math.ts',
          relativePath: 'src/math.ts',
          range: { start: { line: 10, column: 16 }, end: { line: 10, column: 28 } },
          preview: 'export function computeTotal()',
          kind: 'definition',
        },
      ],
    });
    expect(parseDefinitionResponse(null)).toBeNull();
  });

  it('enforces LRU limit, TTL expiration, and shorter TTL for warming fallback responses', () => {
    let clock = 1000;
    const cache = createCodeDefinitionCache({ maxEntries: 2, ttlMs: 10_000, now: () => clock });
    const k1 = definitionCacheKey({ connKey: 'c1', directory: '/repo', path: '/a.ts', contentRevision: 1, line: 1, column: 2 });
    const k2 = definitionCacheKey({ connKey: 'c1', directory: '/repo', path: '/b.ts', contentRevision: 1, line: 1, column: 2 });
    const k3 = definitionCacheKey({ connKey: 'c1', directory: '/repo', path: '/c.ts', contentRevision: 1, line: 1, column: 2 });

    cache.set(k1, { source: 'static', symbol: 'a', locations: [], lspWarming: true });
    cache.set(k2, { source: 'lsp', symbol: 'b', locations: [] });

    // Touch k1 before adding k3 so k2 becomes oldest and gets evicted.
    expect(cache.get(k1)?.symbol).toBe('a');
    cache.set(k3, { source: 'ts-service', symbol: 'c', locations: [] });
    expect(cache.size()).toBe(2);
    expect(cache.get(k2)).toBeNull();
    expect(cache.get(k3)?.symbol).toBe('c');

    // After 2 seconds, warming k1 expires while regular k3 remains valid.
    clock += 2000;
    expect(cache.get(k1)).toBeNull();
    expect(cache.get(k3)?.symbol).toBe('c');

    clock += 9000;
    expect(cache.get(k3)).toBeNull();
  });

  it('deduplicates adjacent same-line navigation entries and enforces history depth', () => {
    const a: DesktopCodeNavEntry = { directory: '/repo', path: '/repo/a.ts', line: 5, column: 2 };
    const aMoved: DesktopCodeNavEntry = { directory: '/repo', path: '/repo/a.ts', line: 5, column: 9 };
    const b: DesktopCodeNavEntry = { directory: '/repo', path: '/repo/b.ts', line: 12, column: 0 };
    const c: DesktopCodeNavEntry = { directory: '/repo', path: '/repo/c.ts', line: 1, column: 0 };

    expect(sameCodeNavEntry(a, aMoved)).toBe(true);
    let stack = pushCodeNavEntry([], a, 2);
    stack = pushCodeNavEntry(stack, aMoved, 2);
    expect(stack).toEqual([aMoved]);
    stack = pushCodeNavEntry(stack, b, 2);
    stack = pushCodeNavEntry(stack, c, 2);
    expect(stack).toEqual([b, c]);
  });
});
