import type { UsageWindow } from '../ui/src/types/quota';

export const RING_SIZE = 34;
export const RING_STROKE = 3;
export const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
export const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
export const RING_FULL_AT = 90;
export const MOBILE_MAX_RINGS = 2;

export type UsageRingInput = {
  key: string;
  label: string;
  fullLabel?: string;
  subtitle?: string;
  window: UsageWindow;
  accountHeading?: string;
  refreshKey?: string;
  stale?: boolean;
  accountError?: string;
};

export type UsageRingEntry = {
  item: UsageRingInput;
  percent: number;
  ringName: string;
  full: boolean;
};

export type UsageRingOverflowRow = {
  item: UsageRingInput;
  percent: number | null;
  valueLabel: string;
};

export type UsageRingSection = {
  heading?: string;
  refreshKey?: string;
  stale: boolean;
  accountError?: string;
  rings: UsageRingEntry[];
  overflowRows: UsageRingOverflowRow[];
};

const SPAN_UNITS: Record<string, string> = { minute: 'm', hour: 'h', day: 'd', week: 'w', month: 'mo' };
const TOTAL_WINDOW = /\b(total|overall)\b|总计|合计|总量|整体/i;

export function clampRingPercent(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function shortWindow(name: string): string | null {
  const long = /^(\d+)\s*(minute|hour|day|week|month)s?$/i.exec(name.trim());
  if (long) return `${long[1]}${SPAN_UNITS[long[2].toLowerCase()]}`;
  return /^\d+(m|h|d|w|mo)$/i.test(name.trim()) ? name.trim() : null;
}

export function poolWord(pool: string): string {
  const [first, second] = pool.trim().split(/[ &]+/);
  if (!first) return '';
  return /^\d/.test(second ?? '') ? `${first} ${second}` : first;
}

/** Short dial label matching Web's UsageRingGrid (`Gemini 5h`, `5h`, `7d`, else label). */
export function usageRingName(item: Pick<UsageRingInput, 'label' | 'fullLabel' | 'subtitle' | 'window'>): string {
  if (item.subtitle) return item.subtitle;
  if (item.fullLabel) return item.label;
  const tail = (item.window.label ?? item.label).split(' · ').pop() ?? '';
  const span = shortWindow(tail);
  if (item.window.pool) {
    const word = poolWord(item.window.pool);
    return word ? `${word} ${span ?? tail}`.trim() : (span ?? item.label);
  }
  return span ?? item.label;
}

export function isTotalWindow(item: Pick<UsageRingInput, 'label' | 'window'>): boolean {
  return TOTAL_WINDOW.test(item.window.label ?? item.label);
}

export function totalsFirst<T extends { item: Pick<UsageRingInput, 'label' | 'window'> }>(rings: readonly T[]): T[] {
  return [
    ...rings.filter(entry => isTotalWindow(entry.item)),
    ...rings.filter(entry => !isTotalWindow(entry.item)),
  ];
}

export function usageRingValueText(window: UsageWindow, percent: number | null): string {
  if (window.valueLabel === '-') return '';
  if (typeof window.valueLabel === 'string') return window.valueLabel;
  return percent === null ? '—' : `${percent}%`;
}

/** Splits rows by account, prioritizes total windows, caps rings at `maxRings`, and demotes extras cleanly. */
export function buildUsageRingSections(
  items: readonly UsageRingInput[],
  displayMode: 'usage' | 'remaining',
  maxRings = MOBILE_MAX_RINGS,
): UsageRingSection[] {
  const groups: Array<{ heading?: string; items: UsageRingInput[] }> = [];
  for (const item of items) {
    if (item.accountHeading || groups.length === 0) {
      groups.push({ heading: item.accountHeading, items: [item] });
    } else {
      groups[groups.length - 1].items.push(item);
    }
  }
  return groups.map(group => {
    const rawRings: UsageRingEntry[] = [];
    const nonPercent: UsageRingInput[] = [];
    for (const item of group.items) {
      const percent = clampRingPercent(displayMode === 'remaining' ? item.window.remainingPercent : item.window.usedPercent);
      if (percent === null) {
        nonPercent.push(item);
      } else {
        rawRings.push({
          item,
          percent,
          ringName: usageRingName(item),
          full: (item.window.usedPercent ?? 0) >= RING_FULL_AT,
        });
      }
    }
    const ordered = totalsFirst(rawRings);
    const limit = Math.max(0, maxRings);
    const rings = ordered.slice(0, limit);
    const overflowRows: UsageRingOverflowRow[] = [
      ...ordered.slice(limit).map(entry => ({
        item: entry.item,
        percent: entry.percent,
        valueLabel: usageRingValueText(entry.item.window, entry.percent),
      })),
      ...nonPercent.map(item => ({
        item,
        percent: null,
        valueLabel: usageRingValueText(item.window, null),
      })),
    ];
    return {
      heading: group.heading,
      refreshKey: group.items.find(item => !!item.refreshKey)?.refreshKey,
      stale: group.items.some(item => item.stale === true),
      accountError: group.items.find(item => !!item.accountError)?.accountError,
      rings,
      overflowRows,
    };
  });
}

export function usageRingResetSummary(
  rings: readonly UsageRingEntry[],
  formatReset: (window: UsageWindow) => string,
  resetsAt: (when: string) => string,
  now = Date.now(),
): string {
  const seen = new Set<string>();
  const begun: Array<{ label: string; when: string }> = [];
  for (const entry of rings) {
    const { resetAt, usedPercent } = entry.item.window;
    if (resetAt == null || resetAt <= now || (usedPercent ?? 0) <= 0) continue;
    const when = formatReset(entry.item.window);
    if (!when || seen.has(when)) continue;
    seen.add(when);
    begun.push({ label: entry.ringName, when });
    if (begun.length >= 2) break;
  }
  if (!begun.length) return '';
  return [resetsAt(begun[0].when), ...begun.slice(1).map(entry => `${entry.label} ${entry.when}`)].join(' · ');
}

export function usageRingSvgDataUri(options: {
  percent: number;
  full: boolean;
  trackColor: string;
  arcColor: string;
  arcOpacity?: number;
  warningColor: string;
}): string {
  const center = RING_SIZE / 2;
  const clamped = Math.max(0, Math.min(100, options.percent));
  const dash = (RING_CIRCUMFERENCE * clamped) / 100;
  const stroke = options.full ? options.warningColor : options.arcColor;
  const arcOpacity = options.full ? 1 : options.arcOpacity ?? 1;
  const trackOpacity = options.full ? '0.2' : '1';
  const trackStroke = options.full ? options.warningColor : options.trackColor;
  const arc = clamped > 0
    ? `<circle cx="${center}" cy="${center}" r="${RING_RADIUS}" fill="none" stroke="${stroke}" stroke-opacity="${arcOpacity}" stroke-width="${RING_STROKE}" stroke-linecap="round" stroke-dasharray="${dash} ${RING_CIRCUMFERENCE}"/>`
    : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${RING_SIZE}" height="${RING_SIZE}" viewBox="0 0 ${RING_SIZE} ${RING_SIZE}"><g transform="rotate(-90 ${center} ${center})"><circle cx="${center}" cy="${center}" r="${RING_RADIUS}" fill="none" stroke="${trackStroke}" stroke-opacity="${trackOpacity}" stroke-width="${RING_STROKE}"/>${arc}</g></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
