import type { SwarmCoverageVector, SwarmScopeVectors } from './swarm-types';

export type VectorMissingRange = Readonly<{
  actor: string;
  from: number;
  through: number;
}>;

export type ScopeMissingRange = Readonly<{
  scope: string;
  actor: string;
  from: number;
  through: number;
}>;

export type VectorComparison = Readonly<{
  covers: boolean;
  comparable: boolean;
  relation: 'equal' | 'ahead' | 'behind' | 'incomparable';
  missing: readonly VectorMissingRange[];
}>;

export type ScopeCoverageCheck = Readonly<{
  covers: boolean;
  comparable: boolean;
  missingScopes: readonly string[];
  gaps: readonly ScopeMissingRange[];
}>;

export type CatalogAdoptionDecision = Readonly<{
  adopt: boolean;
  preserveExisting: boolean;
  reason: 'covered' | 'behind_coverage' | 'incomparable_coverage' | 'missing_scopes' | 'revoked';
  missingScopes: readonly string[];
  gaps: readonly ScopeMissingRange[];
  mergedCoverage?: SwarmScopeVectors;
}>;

const nonNegInt = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

export function compareVector(candidate: SwarmCoverageVector | undefined, seen: SwarmCoverageVector | undefined): VectorComparison {
  const left = candidate ?? {};
  const right = seen ?? {};
  const actors = new Set([...Object.keys(left), ...Object.keys(right)]);
  const missing: VectorMissingRange[] = [];
  let hasHigher = false;
  let hasLower = false;

  for (const actor of [...actors].sort()) {
    const c = nonNegInt(left[actor]);
    const s = nonNegInt(right[actor]);
    if (c < s) {
      hasLower = true;
      missing.push({ actor, from: c + 1, through: s });
    } else if (c > s) {
      hasHigher = true;
    }
  }

  if (!hasLower && !hasHigher) {
    return { covers: true, comparable: true, relation: 'equal', missing: [] };
  }
  if (!hasLower && hasHigher) {
    return { covers: true, comparable: true, relation: 'ahead', missing: [] };
  }
  if (hasLower && !hasHigher) {
    return { covers: false, comparable: true, relation: 'behind', missing };
  }
  return { covers: false, comparable: false, relation: 'incomparable', missing };
}

export function mergeVectors(left: SwarmCoverageVector | undefined, right: SwarmCoverageVector | undefined): SwarmCoverageVector {
  const a = left ?? {};
  const b = right ?? {};
  const merged: Record<string, number> = {};
  const actors = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const actor of [...actors].sort()) {
    const maxVal = Math.max(nonNegInt(a[actor]), nonNegInt(b[actor]));
    if (maxVal > 0) merged[actor] = maxVal;
  }
  return merged;
}

export function mergeScopeVectors(left: SwarmScopeVectors | undefined, right: SwarmScopeVectors | undefined): SwarmScopeVectors {
  const a = left ?? {};
  const b = right ?? {};
  const merged: Record<string, SwarmCoverageVector> = {};
  const scopes = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const scope of [...scopes].sort()) {
    merged[scope] = mergeVectors(a[scope], b[scope]);
  }
  return merged;
}

export function checkScopeCoverage(
  candidateCoverage: SwarmScopeVectors | undefined,
  seenCoverage: SwarmScopeVectors | undefined,
): ScopeCoverageCheck {
  const candidate = candidateCoverage ?? {};
  const seen = seenCoverage ?? {};
  const missingScopes: string[] = [];
  const gaps: ScopeMissingRange[] = [];
  let comparable = true;

  for (const scope of Object.keys(seen).sort()) {
    const required = seen[scope];
    if (!required || Object.keys(required).length === 0) continue;
    const available = candidate[scope];
    if (!available) {
      missingScopes.push(scope);
    }
    const cmp = compareVector(available, required);
    if (!cmp.comparable) comparable = false;
    for (const item of cmp.missing) {
      gaps.push({ scope, actor: item.actor, from: item.from, through: item.through });
    }
  }

  return {
    covers: gaps.length === 0 && missingScopes.length === 0,
    comparable,
    missingScopes,
    gaps,
  };
}

export function canAdoptCatalogSnapshot(input: {
  candidateCoverage: SwarmScopeVectors | undefined;
  seenCoverage: SwarmScopeVectors | undefined;
  revoked?: boolean;
}): CatalogAdoptionDecision {
  if (input.revoked) {
    return {
      adopt: false,
      preserveExisting: false,
      reason: 'revoked',
      missingScopes: [],
      gaps: [],
    };
  }
  const check = checkScopeCoverage(input.candidateCoverage, input.seenCoverage);
  if (check.covers) {
    return {
      adopt: true,
      preserveExisting: false,
      reason: 'covered',
      missingScopes: [],
      gaps: [],
      mergedCoverage: mergeScopeVectors(input.seenCoverage, input.candidateCoverage),
    };
  }
  const reason = !check.comparable
    ? 'incomparable_coverage'
    : check.missingScopes.length > 0
      ? 'missing_scopes'
      : 'behind_coverage';
  return {
    adopt: false,
    preserveExisting: true,
    reason,
    missingScopes: check.missingScopes,
    gaps: check.gaps,
  };
}
