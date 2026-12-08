import fuzzysort from 'fuzzysort';
import { scoreMentionTitle } from '../composer-autocomplete/mention-rank';

/** Fuzzy snippet scores are noisy for guaranteed content hits, so recency outweighs them inside a tier. */
const DETAIL_RELEVANCE_WEIGHT = 0.3;
/** Keep title fuzzysort length bias subtle inside direct title matches so recency and focus lead cleanly. */
const TITLE_FUZZY_WEIGHT = 0.04;
const TITLE_MULTI_TERM_WEIGHT = 0.18;
const TITLE_FUZZY_TIER_WEIGHT = 0.25;
/** Soft bonus for title prefix matches inside the unified direct-title tier (instead of an absolute tier wall). */
const PREFIX_BONUS = 0.12;

/** Epoch-ms threshold (~2001-09-09) distinguishing wall-clock timestamps from synthetic test numbers. */
const EPOCH_MS_THRESHOLD = 1_000_000_000_000;
/** Dual-scale hyperbolic recency decay: sharp across hours/days (72h) while staying ordered across weeks (14d). */
const SHORT_RECENCY_HALF_LIFE_HOURS = 72;
const MEDIUM_RECENCY_HALF_LIFE_HOURS = 336;
const SHORT_RECENCY_MIX = 0.75;
const MEDIUM_RECENCY_MIX = 0.25;
const RECENCY_DECAY_WEIGHT = 0.8;
const RECENCY_RANK_WEIGHT = 0.2;
const FOCUSED_DETAIL_MAX_LEN = 64;

/** Focus-context proximity boosts (additive inside each title tier). */
const FOCUS_SAME_DIRECTORY_BOOST = 0.6;
const FOCUS_SAME_DIRECTORY_BRANCH_BONUS = 0.15;
const FOCUS_NESTED_DIRECTORY_BOOST = 0.48;
const FOCUS_NESTED_DIRECTORY_BRANCH_BONUS = 0.12;
const FOCUS_SAME_PROJECT_BOOST = 0.32;
const FOCUS_SAME_PROJECT_BRANCH_BONUS = 0.18;
const FOCUS_CROSS_PROJECT_FEATURE_BRANCH_BOOST = 0.16;

const DEFAULT_BRANCH_NAMES = new Set(['main', 'master', 'dev', 'develop', 'trunk', 'default', 'head']);

export type CommandPaletteFocusContext = {
  /** Active workspace / worktree directory (focused session or draft). */
  directory?: string | null;
  /** Active project identifier (Yuri project ID or canonical repository ID). */
  projectId?: string | null;
  /** Active project root path (used as containment fallback when projectId is absent). */
  projectPath?: string | null;
  /** Active git branch name (e.g. `feat/nsh-desktop`). */
  branch?: string | null;
};

export type CommandPaletteRankCandidate = {
  title: string;
  detail?: string;
  time?: number;
  directory?: string | null;
  projectId?: string | null;
  branch?: string | null;
};

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const isBoundaryChar = (ch: string | undefined): boolean =>
  !ch || ch === '/' || ch === '\\' || ch === '_' || ch === '-' || ch === '.' || ch === ' ' || ch === ':';

function normalizeDir(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const cleaned = value.trim().replace(/\\/g, '/');
  if (!cleaned) return '';
  if (cleaned === '/') return '/';
  return cleaned.replace(/\/+$/, '');
}

function isWithinDir(candidate: string, root: string): boolean {
  if (!candidate || !root) return false;
  if (candidate === root) return true;
  return candidate.startsWith(root === '/' || root.endsWith(':/') ? root : `${root}/`);
}

function normalizeId(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeBranch(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().replace(/^refs\/heads\//i, '').replace(/^heads\//i, '');
  if (!trimmed || trimmed.toUpperCase() === 'HEAD') return '';
  return trimmed.toLowerCase();
}

type NormalizedFocusContext = {
  directory: string;
  projectId: string;
  projectPath: string;
  branch: string;
  isFeatureBranch: boolean;
};

function normalizeFocusContext(focus: CommandPaletteFocusContext | null | undefined): NormalizedFocusContext | null {
  if (!focus) return null;
  const directory = normalizeDir(focus.directory);
  const projectId = normalizeId(focus.projectId);
  const projectPath = normalizeDir(focus.projectPath);
  const branch = normalizeBranch(focus.branch);
  if (!directory && !projectId && !projectPath && !branch) return null;
  return {
    directory,
    projectId,
    projectPath,
    branch,
    isFeatureBranch: Boolean(branch && !DEFAULT_BRANCH_NAMES.has(branch)),
  };
}

function scoreFocusAffinity(item: CommandPaletteRankCandidate, focus: NormalizedFocusContext | null): number {
  if (!focus) return 0;
  const itemDir = normalizeDir(item.directory);
  const itemProjectId = normalizeId(item.projectId);
  const itemBranch = normalizeBranch(item.branch);
  const sameBranch = Boolean(focus.branch && itemBranch && itemBranch === focus.branch);

  if (focus.directory && itemDir) {
    if (itemDir === focus.directory) {
      return FOCUS_SAME_DIRECTORY_BOOST + (sameBranch ? FOCUS_SAME_DIRECTORY_BRANCH_BONUS : 0);
    }
    if (isWithinDir(itemDir, focus.directory) || isWithinDir(focus.directory, itemDir)) {
      return FOCUS_NESTED_DIRECTORY_BOOST + (sameBranch ? FOCUS_NESTED_DIRECTORY_BRANCH_BONUS : 0);
    }
  }

  const sameProject =
    Boolean(focus.projectId && itemProjectId && itemProjectId === focus.projectId) ||
    Boolean(focus.projectPath && itemDir && isWithinDir(itemDir, focus.projectPath));
  if (sameProject) {
    return FOCUS_SAME_PROJECT_BOOST + (sameBranch ? FOCUS_SAME_PROJECT_BRANCH_BONUS : 0);
  }

  if (sameBranch && focus.isFeatureBranch) {
    return FOCUS_CROSS_PROJECT_FEATURE_BRANCH_BOOST;
  }

  return 0;
}

function scoreMultiTermText(
  terms: readonly string[],
  normalizedText: string,
): { matched: number; ordered: boolean; quality: number } {
  if (!normalizedText) return { matched: 0, ordered: false, quality: 0 };
  let matched = 0;
  let ordered = true;
  let lastPos = -1;
  let boundaryHits = 0;
  let firstPos = -1;
  for (const term of terms) {
    const idx = normalizedText.indexOf(term);
    if (idx < 0) continue;
    matched += 1;
    if (firstPos < 0 || idx < firstPos) firstPos = idx;
    if (idx >= lastPos) {
      lastPos = idx + term.length;
    } else {
      ordered = false;
    }
    if (idx === 0 || isBoundaryChar(normalizedText[idx - 1])) {
      boundaryHits += 1;
    }
  }
  if (matched === 0) return { matched: 0, ordered: false, quality: 0 };
  const coverage = matched / terms.length;
  const boundaryRatio = boundaryHits / matched;
  const earlyBonus = firstPos >= 0 ? Math.max(0, 1 - firstPos / 40) : 0;
  const orderBonus = ordered && matched === terms.length ? 0.2 : 0;
  const quality = Math.min(0.95, coverage * 0.45 + boundaryRatio * 0.2 + earlyBonus * 0.15 + orderBonus);
  return { matched, ordered: ordered && matched === terms.length, quality };
}

function scoreDetailRelevance(
  normalizedQuery: string,
  terms: readonly string[],
  normalizedDetail: string,
  fuzzyDetailScore: number,
): number {
  if (!normalizedDetail) return fuzzyDetailScore;
  if (terms.length > 1) {
    const token = scoreMultiTermText(terms, normalizedDetail);
    if (token.matched === terms.length) {
      return Math.max(fuzzyDetailScore, 0.55 + token.quality * 0.35);
    }
    if (token.matched > 0) {
      return Math.max(fuzzyDetailScore, (token.matched / terms.length) * 0.45);
    }
    return fuzzyDetailScore;
  }
  // Short, focused detail fields (file paths, keyword tags) with exact boundary/segment hits
  // score higher than long conversational snippets where the term only appeared in passing.
  if (normalizedDetail.length <= FOCUSED_DETAIL_MAX_LEN) {
    const idx = normalizedDetail.indexOf(normalizedQuery);
    if (idx >= 0) {
      const starts = idx === 0 || isBoundaryChar(normalizedDetail[idx - 1]);
      const ends =
        idx + normalizedQuery.length === normalizedDetail.length ||
        isBoundaryChar(normalizedDetail[idx + normalizedQuery.length]);
      if (starts && ends) return Math.max(fuzzyDetailScore, 0.95);
      if (starts) return Math.max(fuzzyDetailScore, 0.85);
    }
    return fuzzyDetailScore;
  }
  return fuzzyDetailScore * (FOCUSED_DETAIL_MAX_LEN / normalizedDetail.length);
}

/**
 * Rank already-recalled results without discarding authoritative content/path hits.
 * Title tiers stay authoritative (exact > direct title [prefix/substring] > multi-term title > fuzzy/cross-field > detail-only);
 * within a tier, prefix preference, smooth time-decay recency, and focus-context proximity (worktree > project/branch > other)
 * blend cleanly so fresh active-workspace results lead without burying exact matches or strong keyword hits.
 */
export function rankCommandPaletteResults<T extends CommandPaletteRankCandidate>(
  results: readonly T[],
  query: string,
  focus?: CommandPaletteFocusContext | null,
): T[] {
  const trimmed = query.trim();
  if (!trimmed) return [...results];
  const normalizedQuery = trimmed.toLowerCase();
  const terms = normalizedQuery.split(/\s+/).filter(Boolean);
  const normalizedFocus = normalizeFocusContext(focus);
  const times = results.flatMap((item) => (isTime(item.time) ? [item.time] : [])).sort((a, b) => a - b);
  const maxTime = times.length > 0 ? times[times.length - 1]! : 0;
  const useEpochDecay = maxTime >= EPOCH_MS_THRESHOLD;
  const refTime = useEpochDecay ? Math.max(Date.now(), maxTime) : maxTime;

  const ordinalRank = (time: number) => {
    if (times.length < 2) return 1;
    let low = 0;
    let high = times.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (times[middle]! < time) low = middle + 1;
      else high = middle;
    }
    return low / (times.length - 1);
  };

  const recency = (time: number | undefined) => {
    if (!isTime(time)) return 0;
    if (useEpochDecay) {
      const ageHours = Math.max(0, refTime - time) / 3_600_000;
      const decay =
        SHORT_RECENCY_MIX / (1 + ageHours / SHORT_RECENCY_HALF_LIFE_HOURS) +
        MEDIUM_RECENCY_MIX / (1 + ageHours / MEDIUM_RECENCY_HALF_LIFE_HOURS);
      return times.length >= 2 ? decay * RECENCY_DECAY_WEIGHT + ordinalRank(time) * RECENCY_RANK_WEIGHT : decay;
    }
    return times.length >= 2 ? ordinalRank(time) : 0;
  };

  return results
    .map((item, index) => {
      const titleFuzzy = fuzzysort.single(trimmed, item.title)?.score ?? 0;
      const detailFuzzy = fuzzysort.single(trimmed, item.detail ?? '')?.score ?? 0;
      let titleScore = scoreMentionTitle(trimmed, item.title, titleFuzzy);
      const normalizedDetail = (item.detail ?? '').toLowerCase();

      if (terms.length > 1 && titleScore < 3) {
        const normalizedTitle = item.title.replace(/^@/, '').toLowerCase();
        const titleTerms = scoreMultiTermText(terms, normalizedTitle);
        if (titleTerms.matched === terms.length) {
          titleScore = Math.max(titleScore, 2 + titleTerms.quality);
        } else if (titleTerms.matched > 0 && titleScore < 1) {
          const combined = scoreMultiTermText(terms, `${normalizedTitle} ${normalizedDetail}`);
          if (combined.matched === terms.length) {
            titleScore = Math.max(titleScore, 1 + (titleTerms.matched / terms.length) * 0.8);
          }
        }
      }

      const rawTier = Math.floor(titleScore);
      const rawFrac = titleScore - rawTier;
      let tier: number;
      let relevanceScore: number;
      if (rawTier >= 5) {
        // Exact title match stays in its own top tier.
        tier = 4;
        relevanceScore = rawFrac * TITLE_FUZZY_WEIGHT;
      } else if (rawTier >= 3) {
        // Prefix (rawTier 4) and substring (rawTier 3) share the direct-title tier so fresh
        // active-worktree substring titles outrank stale unrelated prefix titles, while prefix
        // still wins ties cleanly via PREFIX_BONUS.
        tier = 3;
        relevanceScore = (rawTier === 4 ? PREFIX_BONUS : 0) + rawFrac * TITLE_FUZZY_WEIGHT;
      } else if (rawTier === 2) {
        tier = 2;
        relevanceScore = rawFrac * TITLE_MULTI_TERM_WEIGHT;
      } else if (rawTier === 1) {
        tier = 1;
        relevanceScore = rawFrac * TITLE_FUZZY_TIER_WEIGHT;
      } else {
        tier = 0;
        relevanceScore =
          scoreDetailRelevance(normalizedQuery, terms, normalizedDetail, detailFuzzy) * DETAIL_RELEVANCE_WEIGHT;
      }

      const focusBoost = scoreFocusAffinity(item, normalizedFocus);
      return {
        item,
        index,
        tier,
        score: relevanceScore + recency(item.time) + focusBoost,
      };
    })
    .sort((a, b) => b.tier - a.tier || b.score - a.score || a.index - b.index)
    .map(({ item }) => item);
}
