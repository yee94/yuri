import { describe, expect, it } from 'vitest';
import {
  canAdoptCatalogSnapshot,
  checkScopeCoverage,
  compareVector,
  mergeVectors,
} from './swarm-vector';

describe('swarm-vector (Y3 / S04 non-regression & coverage)', () => {
  it('detects strict coverage, equality, behind, and incomparable vectors', () => {
    expect(compareVector({ a: 8, b: 4 }, { a: 8, b: 4 })).toEqual({
      covers: true,
      comparable: true,
      relation: 'equal',
      missing: [],
    });

    expect(compareVector({ a: 8, b: 6 }, { a: 8, b: 4 })).toEqual({
      covers: true,
      comparable: true,
      relation: 'ahead',
      missing: [],
    });

    expect(compareVector({ a: 7, b: 4 }, { a: 8, b: 4 })).toEqual({
      covers: false,
      comparable: true,
      relation: 'behind',
      missing: [{ actor: 'a', from: 8, through: 8 }],
    });

    // S04 canonical case: M has seen {a:8, b:4}, candidate C has {a:7, b:6}
    expect(compareVector({ a: 7, b: 6 }, { a: 8, b: 4 })).toEqual({
      covers: false,
      comparable: false,
      relation: 'incomparable',
      missing: [{ actor: 'a', from: 8, through: 8 }],
    });
  });

  it('checks multi-scope coverage and separates missing scopes from missing actor gaps', () => {
    const seen = {
      'catalog/p1': { a: 8, b: 4 },
      'catalog/p2': { a: 3 },
    };
    const candidate = {
      'catalog/p1': { a: 7, b: 6 },
    };

    const result = checkScopeCoverage(candidate, seen);
    expect(result.covers).toBe(false);
    expect(result.comparable).toBe(false);
    expect(result.missingScopes).toEqual(['catalog/p2']);
    expect(result.gaps).toEqual([
      { scope: 'catalog/p1', actor: 'a', from: 8, through: 8 },
      { scope: 'catalog/p2', actor: 'a', from: 1, through: 3 },
    ]);
  });

  it('refuses adopting a catalog snapshot when candidate is behind or incomparable, then adopts once caught up', () => {
    const seen = { 'catalog/main': { a: 8, b: 4 } };

    // Incomparable candidate C ({a:7, b:6}) must not overwrite M
    const blocked = canAdoptCatalogSnapshot({
      candidateCoverage: { 'catalog/main': { a: 7, b: 6 } },
      seenCoverage: seen,
      revoked: false,
    });
    expect(blocked.adopt).toBe(false);
    expect(blocked.preserveExisting).toBe(true);
    expect(blocked.reason).toBe('incomparable_coverage');
    expect(blocked.gaps).toEqual([{ scope: 'catalog/main', actor: 'a', from: 8, through: 8 }]);

    // After C catches up to {a:8, b:6}, adoption is allowed
    const ready = canAdoptCatalogSnapshot({
      candidateCoverage: { 'catalog/main': { a: 8, b: 6 } },
      seenCoverage: seen,
      revoked: false,
    });
    expect(ready.adopt).toBe(true);
    expect(ready.preserveExisting).toBe(false);
    expect(ready.mergedCoverage).toEqual({ 'catalog/main': { a: 8, b: 6 } });
  });

  it('prioritizes authorization revocation over cache continuity', () => {
    const decision = canAdoptCatalogSnapshot({
      candidateCoverage: { 'catalog/main': { a: 1, b: 1 } },
      seenCoverage: { 'catalog/main': { a: 8, b: 4 } },
      revoked: true,
    });
    expect(decision.adopt).toBe(false);
    expect(decision.preserveExisting).toBe(false);
    expect(decision.reason).toBe('revoked');
  });

  it('merges vectors monotonically without losing progress', () => {
    expect(mergeVectors({ a: 8, b: 4 }, { a: 7, b: 6, c: 2 })).toEqual({ a: 8, b: 6, c: 2 });
  });
});
