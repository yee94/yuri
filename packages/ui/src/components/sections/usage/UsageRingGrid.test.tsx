import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderResult, UsageWindow } from '@/types/quota';
import {
  hasMultipleAccountSections,
  resolveMagpieAccountTargetForWindows,
} from '@/lib/quota/magpieRefresh';
import { formatCompactQuotaValueLabel } from '@/lib/quota/compactValueLabel';

vi.mock('@/components/icon/Icon', () => ({ Icon: () => null }));
vi.mock('@/components/ui/ProviderLogo', () => ({
  ProviderLogo: ({ providerId, className }: { providerId: string; className?: string }) => (
    <span data-logo={providerId} className={className} />
  ),
}));
vi.mock('@/lib/i18n', () => ({
  getCurrentIntlLocale: () => 'en-US',
  useI18n: () => ({ locale: 'zh-CN', t: (key: string, values?: Record<string, unknown>) => (values?.when ? `resets[${values.when}]` : key) }),
}));
import { SortableUsageItem, SortableUsageList, UsageProviderLogo } from './SortableUsageCards';
import { UsageRingGrid, type UsageRingItem } from './UsageRingGrid';

const win = (patch: Partial<UsageWindow> = {}): UsageWindow => ({
  usedPercent: 30, remainingPercent: 70, windowSeconds: null, resetAfterSeconds: null,
  resetAt: null, resetAtFormatted: null, resetAfterFormatted: null, ...patch,
});
const item = (key: string, window: UsageWindow, label = key): UsageRingItem => ({ key, label, window });
const render = (items: UsageRingItem[], displayMode: 'usage' | 'remaining' = 'usage') =>
  renderToStaticMarkup(<UsageRingGrid items={items} displayMode={displayMode} timeFormatPreference="24h" />);

describe('UsageRingGrid', () => {
  it('draws one neutral ring per window with a percentage', () => {
    const html = render([item('5h', win({ usedPercent: 30 })), item('7d', win({ usedPercent: 85, remainingPercent: 15 }))]);
    expect(html.match(/role="progressbar"/g)).toHaveLength(2);
    expect(html).toContain('30%');
    expect(html).toContain('85%');
    expect(html).not.toContain('var(--status-');
  });

  it('turns a nearly spent window amber', () => {
    const html = render([item('7d', win({ usedPercent: 95, remainingPercent: 5 }))]);
    expect(html).toContain('var(--status-warning)');
  });

  it('follows the used/remaining display mode but keeps the amber on used', () => {
    const html = render([item('7d', win({ usedPercent: 95, remainingPercent: 5 }))], 'remaining');
    expect(html).toContain('aria-valuenow="5"');
    expect(html).toContain('var(--status-warning)');
  });

  it('says one reset time when the windows agree and names the later ones when they differ', () => {
    const now = Date.now();
    const hour = 3600_000;
    const same = render([
      item('a', win({ resetAt: now + 5 * hour }), 'A'),
      item('b', win({ resetAt: now + 5 * hour }), 'B'),
    ]);
    expect(same.match(/>resets\[/g)).toHaveLength(1);
    const apart = render([
      item('a', win({ resetAt: now + 5 * hour }), 'A'),
      item('b', win({ resetAt: now + 30 * hour }), 'B'),
    ]);
    expect(apart.match(/>resets\[/g)).toHaveLength(1);
    expect(apart).toMatch(/\] · B /);
  });

  it('shows mobile reset times as a countdown or tomorrow while keeping the clock in the tooltip', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 10, 22, 12));
      const items = [
        item('a', win({ resetAt: new Date(2026, 10, 22, 14).getTime() }), 'A'),
        item('b', win({ resetAt: new Date(2026, 10, 23, 9).getTime() }), 'B'),
      ];
      const html = renderToStaticMarkup(
        <UsageRingGrid items={items} displayMode="usage" timeFormatPreference="24h" layout="mobile" />,
      );
      expect(html).toContain('>resets[2小时后] · B 明天 09:00<');
      expect(html).toContain('resets[14:00]');
      expect(render(items)).not.toContain('2小时后');

      vi.setSystemTime(new Date(2026, 10, 22, 23, 45));
      const nearMidnight = [item('a', win({ resetAt: new Date(2026, 10, 23, 0, 5).getTime() }))];
      expect(renderToStaticMarkup(
        <UsageRingGrid items={nearMidnight} displayMode="usage" timeFormatPreference="24h" layout="mobile" />,
      )).toContain('>resets[20分钟后]<');
    } finally {
      vi.useRealTimers();
    }
  });

  it('names rings by their span and pool like Magpie', () => {
    const html = render([
      item('a', win({ label: '5 hours' }), 'x'),
      item('b', win({ label: '7 days', pool: 'Claude & GPT' }), 'y'),
    ]);
    expect(html).toContain('>5h<');
    expect(html).toContain('>Claude 7d<');
  });

  it('draws a card\'s first three windows as rings and says the rest in words below', () => {
    const html = render(['a', 'b', 'c', 'd', 'e'].map((key) => item(key, win())));
    expect(html.match(/role="progressbar"/g)).toHaveLength(3);
    expect(html).not.toContain('+2');
    expect(html).toContain('>d<');
    expect(html).toContain('>e<');
  });

  it('puts a total window ahead of the per-model ones before the cap', () => {
    const html = render([
      item('a', win({ usedPercent: 11 }), 'Cursor Models'),
      item('b', win({ usedPercent: 22 }), 'Other Models'),
      item('c', win({ usedPercent: 33 }), 'Grok Bot'),
      item('d', win({ usedPercent: 44 }), 'Total'),
    ]);
    expect(html.indexOf('Total · 44%')).toBeLessThan(html.indexOf('Cursor Models · 11%'));
    expect(html.match(/role="progressbar"/g)).toHaveLength(3);
    expect(html).toContain('>Grok Bot<');
    expect(html).toContain('>33%<');
  });

  it('keeps pooled windows to three rings too and says the rest in words', () => {
    const html = render(['a', 'b', 'c', 'd'].map((key) => item(key, win({ pool: 'Gemini' }))));
    expect(html.match(/role="progressbar"/g)).toHaveLength(3);
    expect(html).toContain('>d<');
  });

  it('limits mobile to two rings per account without dropping overflow values', () => {
    const items = ['alice', 'bob'].flatMap((accountName) => [
      item(`${accountName}-5h`, win({ accountName }), `${accountName} 5h`),
      item(`${accountName}-7d`, win({ accountName, usedPercent: 42 }), `${accountName} 7d`),
      item(`${accountName}-total`, win({ accountName }), 'Total'),
    ]);
    const html = renderToStaticMarkup(
      <UsageRingGrid items={items} displayMode="usage" timeFormatPreference="24h" layout="mobile" />,
    );
    expect(html.match(/role="progressbar"/g)).toHaveLength(4);
    expect(html.match(/aria-label="Total"/g)).toHaveLength(2);
    expect(html).toContain('aria-label="alice 5h"');
    expect(html).toContain('aria-label="bob 5h"');
    expect(html).toContain('>alice 7d<');
    expect(html).toContain('>bob 7d<');
    expect(html.match(/>42%</g)).toHaveLength(2);
  });

  it('names a remote Magpie\'s pooled window by its span, not by its whole name', () => {
    const html = render([item('a', win({ label: 'Gemini · 5 hours', pool: 'Gemini' }), 'Gemini · 5 hours')]);
    expect(html).toContain('>Gemini 5h<');
  });

  it('keeps windows without a percentage as a label/value line instead of an empty ring', () => {
    const html = render([item('credits', win({ usedPercent: null, remainingPercent: null, valueLabel: '$12' }), 'Credits')]);
    expect(html).not.toContain('role="progressbar"');
    expect(html).toContain('Credits');
    expect(html).toContain('$12');
  });

  it('titles each account only when several accounts share the provider', () => {
    const html = render([
      item('a1', win({ accountName: 'alice' })),
      item('a2', win({ accountName: 'alice' })),
      item('b1', win({ accountName: 'bob' })),
    ]);
    expect(html.match(/>alice</g)).toHaveLength(1);
    expect(html.match(/>bob</g)).toHaveLength(1);
    expect(html.match(/role="progressbar"/g)).toHaveLength(3);
  });

  it('shows the pace prediction only when asked', () => {
    const now = Date.now();
    const window = win({ usedPercent: 60, resetAt: now + 3600_000, windowSeconds: 7200 });
    const off = renderToStaticMarkup(<UsageRingGrid items={[item('x', window)]} displayMode="usage" timeFormatPreference="24h" />);
    const on = renderToStaticMarkup(<UsageRingGrid items={[item('x', window)]} displayMode="usage" timeFormatPreference="24h" showPace />);
    expect(off).not.toContain('+120%');
    expect(on).toContain('+120%');
  });

  it('opts usage card logo drag handles out of the 36px mobile button floor', () => {
    const html = renderToStaticMarkup(
      <SortableUsageList ids={['claude', 'antigravity']}>
        <SortableUsageItem id="claude">
          <UsageProviderLogo providerId="claude" name="Claude Code" className="size-4 shrink-0" />
        </SortableUsageItem>
        <SortableUsageItem id="antigravity">
          <UsageProviderLogo providerId="antigravity" name="Antigravity" className="size-4 shrink-0" />
        </SortableUsageItem>
      </SortableUsageList>,
    );
    expect(html.match(/data-usage-drag-handle="true"/g)).toHaveLength(2);
    expect(html.match(/data-mobile-press-feedback="none"/g)).toHaveLength(2);

    const here = dirname(fileURLToPath(import.meta.url));
    const mobileCss = readFileSync(join(here, '../../../styles/mobile.css'), 'utf-8');
    expect(mobileCss).toMatch(
      /button\[data-usage-drag-handle="true"\],\s*:root\.mobile-pointer:not\(\.desktop-runtime\)\s*\[data-usage-drag-handle="true"\]\[role="button"\]\s*\{\s*min-height:\s*0\s*!important;\s*min-width:\s*0\s*!important;/,
    );
    expect(mobileCss).toMatch(
      /button\[data-usage-refresh-btn="true"\]\s*\{\s*min-height:\s*0\s*!important;\s*min-width:\s*0\s*!important;/,
    );
  });

  it('renders inline section actions for multi-account headings and resolves exact Magpie account targets', () => {
    const items = [
      item('a1', win({ accountName: 'Alice', accountIndex: 0 }), '5h'),
      item('b1', win({ accountName: 'Bob', accountIndex: 1 }), '5h'),
    ];
    const html = renderToStaticMarkup(
      <UsageRingGrid
        items={items}
        displayMode="usage"
        timeFormatPreference="24h"
        renderSectionAction={(section) => (
          <button type="button" data-refresh-account={section.heading}>refresh</button>
        )}
      />,
    );
    expect(html).toContain('data-refresh-account="Alice"');
    expect(html).toContain('data-refresh-account="Bob"');
    expect(hasMultipleAccountSections(items.map((entry) => entry.window))).toBe(true);
    expect(hasMultipleAccountSections([win({ accountName: 'Alice' })])).toBe(false);

    const result: ProviderResult = {
      providerId: 'magpie:gw:agy-tui',
      providerName: 'Antigravity (agy TUI) · Magpie',
      source: 'magpie',
      sourceId: 'gw',
      upstreamProviderId: 'agy-tui',
      ok: true,
      configured: true,
      fetchedAt: 1000,
      usage: {
        windows: {},
        accounts: [
          { id: 'acc-1', name: 'Alice', user: 'alice@example.com', plan: '', kind: 'subscription', from: '', balance: '', readAt: 1000, stale: false, manualRefresh: true, windows: {} },
          { id: 'acc-2', name: 'Bob', user: 'bob@example.com', plan: '', kind: 'subscription', from: '', balance: '', readAt: 1000, stale: false, windows: {} },
          { id: 'acc-3', name: 'EmptyUser', user: '', plan: '', kind: 'subscription', from: '', balance: '', readAt: 1000, stale: false, manualRefresh: true, windows: {} },
        ],
      },
    };
    expect(resolveMagpieAccountTargetForWindows(result, [items[0].window])).toEqual({
      target: { sourceId: 'gw', provider: 'agy-tui', user: 'alice@example.com' },
      label: 'Alice',
    });
    // Auto-refreshed accounts (manualRefresh not set) and empty-user accounts must not expose manual refresh.
    expect(resolveMagpieAccountTargetForWindows(result, [items[1].window])).toBeNull();
    expect(resolveMagpieAccountTargetForWindows(result, [win({ accountName: 'EmptyUser', accountIndex: 2 })])).toBeNull();
  });

  it('compacts large numeric quota/credit labels without altering small values or dates', () => {
    expect(formatCompactQuotaValueLabel('44077.55 credits')).toBe('44.1K credits');
    expect(formatCompactQuotaValueLabel('5440.18 / 200000')).toBe('5.4K / 200K');
    expect(formatCompactQuotaValueLabel('1551.94 / 100000')).toBe('1.6K / 100K');
    expect(formatCompactQuotaValueLabel('$12,500.50')).toBe('$12.5K');
    expect(formatCompactQuotaValueLabel('12.5 USD')).toBe('12.5 USD');
    expect(formatCompactQuotaValueLabel('2026-12-10')).toBe('2026-12-10');
    expect(formatCompactQuotaValueLabel('∞')).toBe('∞');
  });
});
