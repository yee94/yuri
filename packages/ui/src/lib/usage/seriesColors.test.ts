import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildModelProviderIndex,
  resolveUsageBrandId,
  resolveUsageFallbackIndex,
  resolveUsageSeriesColor,
  resolveUsageSeriesCssColor,
  resolveUsageSeriesSwatch,
  USAGE_BRAND_PALETTES,
  USAGE_FALLBACK_PALETTES,
  USAGE_OTHER_PALETTE,
  USAGE_TOTAL_PALETTE,
  type UsageBrandId,
} from './seriesColors';

const here = path.dirname(fileURLToPath(import.meta.url));
const usageInsightsCssPath = path.join(here, '../../components/usage-insights/usage-insights.css');

describe('usage seriesColors', () => {
  it('assigns fixed, distinct representative brand colors to Gemini, Codex, and Claude independent of rank', () => {
    const gemini = resolveUsageSeriesColor({ key: 'gemini', label: 'Gemini', dimension: 'provider' });
    const codex = resolveUsageSeriesColor({ key: 'codex', label: 'Codex', dimension: 'provider' });
    const claude = resolveUsageSeriesColor({ key: 'claude', label: 'Claude', dimension: 'provider' });

    expect(gemini.kind).toBe('brand');
    expect(gemini.brandId).toBe('gemini');
    expect(codex.kind).toBe('brand');
    expect(codex.brandId).toBe('codex');
    expect(claude.kind).toBe('brand');
    expect(claude.brandId).toBe('claude');

    expect(new Set([gemini.dark.solid, codex.dark.solid, claude.dark.solid]).size).toBe(3);
    expect(new Set([gemini.light.solid, codex.light.solid, claude.light.solid]).size).toBe(3);

    // Identical resolution regardless of caller or order
    expect(resolveUsageSeriesSwatch({ key: 'gemini', dimension: 'provider' }, true))
      .toEqual(USAGE_BRAND_PALETTES.gemini.dark);
    expect(resolveUsageSeriesSwatch({ key: 'codex', dimension: 'provider' }, true))
      .toEqual(USAGE_BRAND_PALETTES.codex.dark);
    expect(resolveUsageSeriesSwatch({ key: 'claude', dimension: 'provider' }, false))
      .toEqual(USAGE_BRAND_PALETTES.claude.light);
  });

  it('matches known provider aliases and routed IDs without false positives', () => {
    expect(resolveUsageBrandId({ key: 'google-vertex', dimension: 'provider' })).toBe('gemini');
    expect(resolveUsageBrandId({ key: 'openai-codex', dimension: 'provider' })).toBe('codex');
    expect(resolveUsageBrandId({ key: 'magpie:prod:codex', dimension: 'provider' })).toBe('codex');
    expect(resolveUsageBrandId({ key: 'anthropic', dimension: 'provider' })).toBe('claude');
    expect(resolveUsageBrandId({ key: 'magpie/cc', dimension: 'provider' })).toBe('claude');
    expect(resolveUsageBrandId({ key: 'deepseek', dimension: 'provider' })).toBe('deepseek');
    expect(resolveUsageBrandId({ key: 'dashscope', dimension: 'provider' })).toBe('qwen');
    expect(resolveUsageBrandId({ key: 'moonshotai', dimension: 'provider' })).toBe('kimi');
    expect(resolveUsageBrandId({ key: 'z.ai', dimension: 'provider' })).toBe('glm');
    expect(resolveUsageBrandId({ key: 'volcengine', dimension: 'provider' })).toBe('doubao');
    expect(resolveUsageBrandId({ key: 'grok', dimension: 'provider' })).toBe('xai');

    // Must not falsely match short aliases like `cc` inside unrelated words
    expect(resolveUsageBrandId({ key: 'account-proxy', dimension: 'provider' })).toBeNull();
    expect(resolveUsageBrandId({ key: 'success-llm', dimension: 'provider' })).toBeNull();
  });

  it('resolves identical colors for chart model series and bottom model leaderboard rows', () => {
    const modelProviders = buildModelProviderIndex([
      { id: 'gpt-5.4', providerId: 'codex' },
      { id: 'gpt-5.4-codex', providerId: 'codex' },
      { id: 'gemini-2.5-pro', providerId: 'gemini' },
      { id: 'claude-opus-4.6', providerId: 'openrouter' },
      { id: 'qwen3-coder', providerId: 'qwen' },
      { id: 'o3-mini', providerId: 'openai' },
      { id: 'custom-internal-7b', providerId: 'my-local-vllm' },
    ]);

    const cases = [
      { id: 'gpt-5.4', providerId: 'codex', expectedBrand: 'codex' },
      { id: 'gpt-5.4-codex', providerId: 'codex', expectedBrand: 'codex' },
      { id: 'gemini-2.5-pro', providerId: 'gemini', expectedBrand: 'gemini' },
      { id: 'claude-opus-4.6', providerId: 'openrouter', expectedBrand: 'claude' },
      { id: 'qwen3-coder', providerId: 'qwen', expectedBrand: 'qwen' },
      { id: 'o3-mini', providerId: 'openai', expectedBrand: 'openai' },
      { id: 'custom-internal-7b', providerId: 'my-local-vllm', expectedBrand: null },
    ] as const;

    for (const c of cases) {
      const fromChartSeries = resolveUsageSeriesColor({
        key: c.id,
        label: c.id,
        providerId: modelProviders.get(c.id),
        dimension: 'model',
      });
      const fromLeaderboardRow = resolveUsageSeriesColor({
        key: c.id,
        label: c.id,
        providerId: c.providerId,
        dimension: 'model',
      });

      expect(fromChartSeries).toEqual(fromLeaderboardRow);
      expect(fromChartSeries.brandId).toBe(c.expectedBrand);
    }
  });

  it('uses deterministic hash fallback for unmatched providers and all projects', () => {
    // Projects never hijack provider brand colors even if the directory contains a brand name
    const projA = resolveUsageSeriesColor({ key: '/repo/gemini-demo', label: 'gemini-demo', dimension: 'project' });
    const projASecond = resolveUsageSeriesColor({ key: '/repo/gemini-demo', label: 'gemini-demo', dimension: 'project' });
    expect(projA.kind).toBe('fallback');
    expect(projA.brandId).toBeNull();
    expect(projA).toEqual(projASecond);
    expect(projA.fallbackIndex).toBe(resolveUsageFallbackIndex('/repo/gemini-demo'));

    const customProvider = resolveUsageSeriesColor({ key: 'local-ollama', label: 'Local Ollama', dimension: 'provider' });
    expect(customProvider.kind).toBe('fallback');
    expect(customProvider.fallbackIndex).toBeGreaterThanOrEqual(0);
    expect(customProvider.fallbackIndex).toBeLessThan(USAGE_FALLBACK_PALETTES.length);

    // Other / Unknown / Total special buckets
    expect(resolveUsageSeriesColor({ key: '__other__', dimension: 'provider' }).kind).toBe('other');
    expect(resolveUsageSeriesColor({ key: '__unknown__', dimension: 'project' }).kind).toBe('other');
    expect(resolveUsageSeriesColor({ key: 'total', dimension: 'total' }).kind).toBe('total');
  });

  it('keeps usage-insights.css light and dark CSS variables in exact parity with seriesColors.ts', () => {
    const css = readFileSync(usageInsightsCssPath, 'utf8');
    const darkSplit = css.indexOf('.dark .yuri-usage');
    expect(darkSplit).toBeGreaterThan(0);
    const lightSection = css.slice(0, darkSplit);
    const darkSection = css.slice(darkSplit);

    const expectVar = (section: string, name: string, hex: string) => {
      expect(section).toContain(`${name}: ${hex};`);
    };

    expectVar(lightSection, '--us-series-total', USAGE_TOTAL_PALETTE.light.solid);
    expectVar(darkSection, '--us-series-total', USAGE_TOTAL_PALETTE.dark.solid);
    expectVar(lightSection, '--us-series-other', USAGE_OTHER_PALETTE.light.solid);
    expectVar(darkSection, '--us-series-other', USAGE_OTHER_PALETTE.dark.solid);

    for (const [brandId, pair] of Object.entries(USAGE_BRAND_PALETTES) as Array<[UsageBrandId, typeof USAGE_OTHER_PALETTE]>) {
      expectVar(lightSection, `--us-brand-${brandId}`, pair.light.solid);
      expectVar(darkSection, `--us-brand-${brandId}`, pair.dark.solid);
      expect(resolveUsageSeriesCssColor({ key: brandId, dimension: 'provider' }))
        .toBe(`var(--us-brand-${brandId})`);
    }

    USAGE_FALLBACK_PALETTES.forEach((pair, index) => {
      expectVar(lightSection, `--us-fallback-${index}`, pair.light.solid);
      expectVar(darkSection, `--us-fallback-${index}`, pair.dark.solid);
    });
  });
});
