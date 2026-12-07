import type { UsageWindow } from '../ui/src/types/quota';

export const RING_SIZE = 34;
export const RING_STROKE = 3;
export const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
export const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
export const RING_FULL_AT = 90;
export const MOBILE_MAX_RINGS = 2;

export type UsageRingInput = {
  key: string; label: string; fullLabel?: string; subtitle?: string; window: UsageWindow;
  accountHeading?: string; refreshKey?: string; stale?: boolean; accountError?: string;
};
export type UsageRingEntry = { item: UsageRingInput; percent: number; ringName: string; full: boolean };
export type UsageRingOverflowRow = { item: UsageRingInput; percent: number | null; valueLabel: string };
export type UsageRingSection = {
  heading?: string; refreshKey?: string; stale: boolean; accountError?: string;
  rings: UsageRingEntry[]; overflowRows: UsageRingOverflowRow[];
};

const SPAN_UNITS: Record<string, string> = { minute: 'm', hour: 'h', day: 'd', week: 'w', month: 'mo' };
const TOTAL_WINDOW = /\b(total|overall)\b|总计|合计|总量|整体/i;

export const clampRingPercent = (value: number | null | undefined): number | null =>
  (typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : null);

export function shortWindow(name: string): string | null {
  const trimmed = name.trim();
  const long = /^(\d+)\s*(minute|hour|day|week|month)s?$/i.exec(trimmed);
  return long ? `${long[1]}${SPAN_UNITS[long[2].toLowerCase()]}` : /^\d+(m|h|d|w|mo)$/i.test(trimmed) ? trimmed : null;
}

export function poolWord(pool: string): string {
  const [first, second] = pool.trim().split(/[ &]+/);
  return !first ? '' : /^\d/.test(second ?? '') ? `${first} ${second}` : first;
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

export const isTotalWindow = (item: Pick<UsageRingInput, 'label' | 'window'>): boolean =>
  TOTAL_WINDOW.test(item.window.label ?? item.label);

export const totalsFirst = <T extends { item: Pick<UsageRingInput, 'label' | 'window'> }>(rings: readonly T[]): T[] => [
  ...rings.filter(entry => isTotalWindow(entry.item)),
  ...rings.filter(entry => !isTotalWindow(entry.item)),
];

export const usageRingValueText = (window: UsageWindow, percent: number | null): string =>
  (window.valueLabel === '-' ? '' : typeof window.valueLabel === 'string' ? window.valueLabel : percent === null ? '—' : `${percent}%`);

/** Splits rows by account, prioritizes total windows, caps rings at `maxRings`, and demotes extras cleanly. */
export function buildUsageRingSections(items: readonly UsageRingInput[], displayMode: 'usage' | 'remaining', maxRings = MOBILE_MAX_RINGS): UsageRingSection[] {
  const groups: Array<{ heading?: string; items: UsageRingInput[] }> = [];
  for (const item of items) {
    if (item.accountHeading || groups.length === 0) groups.push({ heading: item.accountHeading, items: [item] });
    else groups[groups.length - 1].items.push(item);
  }
  const limit = Math.max(0, maxRings);
  return groups.map(group => {
    const rawRings: UsageRingEntry[] = [], nonPercent: UsageRingInput[] = [];
    for (const item of group.items) {
      const percent = clampRingPercent(displayMode === 'remaining' ? item.window.remainingPercent : item.window.usedPercent);
      if (percent === null) nonPercent.push(item);
      else rawRings.push({ item, percent, ringName: usageRingName(item), full: (item.window.usedPercent ?? 0) >= RING_FULL_AT });
    }
    const ordered = totalsFirst(rawRings);
    return {
      heading: group.heading,
      refreshKey: group.items.find(item => !!item.refreshKey)?.refreshKey,
      stale: group.items.some(item => item.stale === true),
      accountError: group.items.find(item => !!item.accountError)?.accountError,
      rings: ordered.slice(0, limit),
      overflowRows: [
        ...ordered.slice(limit).map(({ item, percent }) => ({ item, percent, valueLabel: usageRingValueText(item.window, percent) })),
        ...nonPercent.map(item => ({ item, percent: null, valueLabel: usageRingValueText(item.window, null) })),
      ],
    };
  });
}

export function usageRingResetSummary(rings: readonly UsageRingEntry[], formatReset: (window: UsageWindow) => string, resetsAt: (when: string) => string, now = Date.now()): string {
  const seen = new Set<string>(), begun: Array<{ label: string; when: string }> = [];
  for (const entry of rings) {
    const { resetAt, usedPercent } = entry.item.window;
    if (resetAt == null || resetAt <= now || (usedPercent ?? 0) <= 0) continue;
    const when = formatReset(entry.item.window);
    if (!when || seen.has(when)) continue;
    seen.add(when);
    begun.push({ label: entry.ringName, when });
    if (begun.length >= 2) break;
  }
  return begun.length ? [resetsAt(begun[0].when), ...begun.slice(1).map(e => `${e.label} ${e.when}`)].join(' · ') : '';
}

export function usageRingSvgDataUri(o: { percent: number; full: boolean; trackColor: string; arcColor: string; arcOpacity?: number; warningColor: string }): string {
  const c = RING_SIZE / 2, clamped = Math.max(0, Math.min(100, o.percent));
  const stroke = o.full ? o.warningColor : o.arcColor;
  const arc = clamped > 0 ? `<circle cx="${c}" cy="${c}" r="${RING_RADIUS}" fill="none" stroke="${stroke}" stroke-opacity="${o.full ? 1 : o.arcOpacity ?? 1}" stroke-width="${RING_STROKE}" stroke-linecap="round" stroke-dasharray="${(RING_CIRCUMFERENCE * clamped) / 100} ${RING_CIRCUMFERENCE}"/>` : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${RING_SIZE}" height="${RING_SIZE}" viewBox="0 0 ${RING_SIZE} ${RING_SIZE}"><g transform="rotate(-90 ${c} ${c})"><circle cx="${c}" cy="${c}" r="${RING_RADIUS}" fill="none" stroke="${o.full ? o.warningColor : o.trackColor}" stroke-opacity="${o.full ? '0.2' : '1'}" stroke-width="${RING_STROKE}"/>${arc}</g></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
