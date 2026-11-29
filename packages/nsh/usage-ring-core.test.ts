import { describe, expect, test } from 'vitest';
import {
  buildUsageRingSections,
  MOBILE_MAX_RINGS,
  poolWord,
  RING_FULL_AT,
  RING_SIZE,
  shortWindow,
  usageRingName,
  usageRingResetSummary,
  usageRingSvgDataUri,
} from './usage-ring-core';
import type { UsageWindow } from '../ui/src/types/quota';

const baseWindow = (overrides: Partial<UsageWindow> = {}): UsageWindow => ({
  usedPercent: null,
  remainingPercent: null,
  windowSeconds: null,
  resetAfterSeconds: null,
  resetAt: null,
  resetAtFormatted: null,
  resetAfterFormatted: null,
  ...overrides,
});

describe('UsageRingGrid core calculations', () => {
  test('matches Web Magpie ring constants, window shorthand and pool words', () => {
    expect(RING_SIZE).toBe(34);
    expect(RING_FULL_AT).toBe(90);
    expect(MOBILE_MAX_RINGS).toBe(2);
    expect(shortWindow('5 hours')).toBe('5h');
    expect(shortWindow('7 days')).toBe('7d');
    expect(shortWindow('30m')).toBe('30m');
    expect(poolWord('Gemini 4 Argon')).toBe('Gemini 4');
    expect(poolWord('Claude')).toBe('Claude');
    expect(usageRingName({ label: '5 hours', window: baseWindow({ pool: 'Gemini 4 Argon', label: 'Gemini · 5 hours' }) })).toBe('Gemini 4 5h');
  });

  test('prioritizes total windows, caps mobile rings at 2 and preserves value-only/missing fallback rows', () => {
    const sections = buildUsageRingSections([
      {
        key: 'a-5h',
        label: '5 hours',
        accountHeading: 'Account Alpha',
        window: baseWindow({ usedPercent: 25, remainingPercent: 75, resetAt: 5000 }),
      },
      {
        key: 'a-sonnet',
        label: 'Sonnet',
        window: baseWindow({ usedPercent: 92, remainingPercent: 8 }),
      },
      {
        key: 'a-total',
        label: 'Total',
        window: baseWindow({ usedPercent: 40, remainingPercent: 60 }),
      },
      {
        key: 'a-balance',
        label: 'Credits',
        window: baseWindow({ valueLabel: '∞' }),
      },
      {
        key: 'a-missing',
        label: 'Missing',
        window: baseWindow({}),
      },
    ], 'usage');

    expect(sections).toHaveLength(1);
    expect(sections[0].rings.map(r => r.item.key)).toEqual(['a-total', 'a-5h']);
    expect(sections[0].overflowRows.map(r => [r.item.key, r.valueLabel])).toEqual([
      ['a-sonnet', '92%'],
      ['a-balance', '∞'],
      ['a-missing', '—'],
    ]);
  });

  test('flags rings >= 90% used and renders valid 34pt SVG data URIs', () => {
    const sections = buildUsageRingSections([
      { key: 'warn', label: 'Weekly', window: baseWindow({ usedPercent: 90, remainingPercent: 10 }) },
    ], 'remaining');
    expect(sections[0].rings[0]).toMatchObject({ percent: 10, full: true });
    const uri = decodeURIComponent(usageRingSvgDataUri({ percent: 10, full: true, trackColor: '#ccc', arcColor: '#000', warningColor: '#f59e0b' }));
    expect(uri).toContain('width="34" height="34"');
    expect(uri).toContain('#f59e0b');
  });

  test('deduplicates reset timestamps in compact summary up to 2 entries', () => {
    const sections = buildUsageRingSections([
      { key: 'w1', label: '5h', window: baseWindow({ usedPercent: 12, resetAt: 10_000 }) },
      { key: 'w2', label: '7d', window: baseWindow({ usedPercent: 20, resetAt: 10_000 }) },
      { key: 'w3', label: 'Monthly', window: baseWindow({ usedPercent: 30, resetAt: 20_000 }) },
    ], 'usage', 3);
    const line = usageRingResetSummary(
      sections[0].rings,
      w => (w.resetAt === 10_000 ? '14:00' : 'Fri 09:00'),
      when => `Resets ${when}`,
      1000,
    );
    expect(line).toBe('Resets 14:00 · Monthly Fri 09:00');
  });
});
