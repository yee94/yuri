import fuzzysort from 'fuzzysort';
import { scoreMentionTitle } from '../composer-autocomplete/mention-rank';

/** Fuzzy snippet scores are noisy for guaranteed content hits, so recency outweighs them inside a tier. */
const RELEVANCE_WEIGHT = 0.3;
/** Epoch-ms threshold (~2001-09-09) distinguishing wall-clock timestamps from synthetic test numbers. */
const EPOCH_MS_THRESHOLD = 1_000_000_000_000;
/** Smooth hyperbolic recency half-life (3 days): today ~0.95–1.0, 1d ~0.75, 3d = 0.50, 7d ~0.30, 30d ~0.09. */
const RECENCY_HALF_LIFE_HOURS = 72;
const RECENCY_DECAY_WEIGHT = 0.85;
const RECENCY_RANK_WEIGHT = 0.15;
const FOCUSED_DETAIL_MAX_LEN = 64;

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const isBoundaryChar = (ch: string | undefined): boolean =>
  !ch || ch === '/' || ch === '\\' || ch === '_' || ch === '-' || ch === '.' || ch === ' ' || ch === ':';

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
 * Title tiers stay authoritative (exact > prefix > substring > multi-term title > fuzzy/cross-field > detail-only);
 * within a tier, rows carrying a `time` are ordered by smooth time-decay recency blended with relevance.
 */
export function rankCommandPaletteResults<T extends { title: string; detail?: string; time?: number }>(
  results: readonly T[],
  query: string,
): T[] {
  const trimmed = query.trim();
  if (!trimmed) return [...results];
  const normalizedQuery = trimmed.toLowerCase();
  const terms = normalizedQuery.split(/\s+/).filter(Boolean);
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
      const decay = 1 / (1 + ageHours / RECENCY_HALF_LIFE_HOURS);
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

      const tier = Math.floor(titleScore);
      const relevance =
        tier > 0
          ? titleScore - tier
          : scoreDetailRelevance(normalizedQuery, terms, normalizedDetail, detailFuzzy);
      return { item, index, tier, score: relevance * RELEVANCE_WEIGHT + recency(item.time) };
    })
    .sort((a, b) => b.tier - a.tier || b.score - a.score || a.index - b.index)
    .map(({ item }) => item);
}
