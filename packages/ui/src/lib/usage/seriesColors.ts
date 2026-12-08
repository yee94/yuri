import type { UsageAnalyticsGroupBy, UsageAnalyticsModelRow } from '../../types/usageAnalytics';

export interface UsageColorSwatch {
  /** Solid fill color for legend dots, flat bars, and tooltips. */
  readonly solid: string;
  /** Luminous 2-stop gradient [lighter highlight, richer base] for bars and ribbons. */
  readonly gradient: readonly [string, string];
}

export interface UsageColorThemePair {
  readonly light: UsageColorSwatch;
  readonly dark: UsageColorSwatch;
}

export type UsageBrandId =
  | 'gemini'
  | 'codex'
  | 'claude'
  | 'openai'
  | 'deepseek'
  | 'qwen'
  | 'kimi'
  | 'minimax'
  | 'doubao'
  | 'glm'
  | 'xai'
  | 'mistral'
  | 'longcat'
  | 'hunyuan'
  | 'mimo'
  | 'copilot'
  | 'cursor'
  | 'openrouter'
  | 'bedrock'
  | 'magpie'
  | 'opencode';

export type UsageSeriesColorKind = 'brand' | 'fallback' | 'other' | 'total';

export interface ResolvedUsageSeriesColor {
  readonly kind: UsageSeriesColorKind;
  readonly brandId: UsageBrandId | null;
  readonly fallbackIndex: number | null;
  /** CSS custom property name defined in usage-insights.css (e.g. `--us-brand-gemini`). */
  readonly cssVar: string;
  readonly light: UsageColorSwatch;
  readonly dark: UsageColorSwatch;
}

export interface UsageSeriesColorInput {
  readonly key: string;
  readonly label?: string | null;
  readonly providerId?: string | null;
  readonly dimension?: UsageAnalyticsGroupBy;
}

/**
 * Fixed representative brand theme colors for AI providers & model families.
 * Aligned with brand identities (e.g. Gemini blue, Codex/OpenAI emerald, Claude terracotta)
 * so charts and leaderboards are immediately recognizable without depending on rank order.
 */
export const USAGE_BRAND_PALETTES: Readonly<Record<UsageBrandId, UsageColorThemePair>> = {
  gemini: {
    light: { solid: '#2575fc', gradient: ['#68b0ff', '#1e68eb'] },
    dark: { solid: '#4d9bff', gradient: ['#86c4ff', '#2f82ff'] },
  },
  codex: {
    light: { solid: '#0e9f76', gradient: ['#34d399', '#059669'] },
    dark: { solid: '#1ec996', gradient: ['#56e8b8', '#10a37f'] },
  },
  claude: {
    light: { solid: '#d96b43', gradient: ['#f29671', '#d15d34'] },
    dark: { solid: '#e8845e', gradient: ['#f7a988', '#d96b43'] },
  },
  openai: {
    light: { solid: '#0d9488', gradient: ['#2dd4bf', '#0f766e'] },
    dark: { solid: '#2dd4bf', gradient: ['#67e8d9', '#0d9488'] },
  },
  deepseek: {
    light: { solid: '#4d6bfe', gradient: ['#7991ff', '#3a54e8'] },
    dark: { solid: '#6984ff', gradient: ['#94a8ff', '#4d6bfe'] },
  },
  qwen: {
    light: { solid: '#6d56eb', gradient: ['#9a87ff', '#5940df'] },
    dark: { solid: '#8672ff', gradient: ['#b1a2ff', '#6a54f0'] },
  },
  kimi: {
    light: { solid: '#0284c7', gradient: ['#38bdf8', '#0369a1'] },
    dark: { solid: '#38bdf8', gradient: ['#7dd3fc', '#0ea5e9'] },
  },
  minimax: {
    light: { solid: '#e11d74', gradient: ['#fb5b99', '#c81464'] },
    dark: { solid: '#f43f8e', gradient: ['#ff79b0', '#e11d74'] },
  },
  doubao: {
    light: { solid: '#9353f5', gradient: ['#bc8eff', '#7c3aed'] },
    dark: { solid: '#ad7cff', gradient: ['#ceaaff', '#8b5cf6'] },
  },
  glm: {
    light: { solid: '#0891b2', gradient: ['#22d3ee', '#0e7490'] },
    dark: { solid: '#22d3ee', gradient: ['#67e8f9', '#06b6d4'] },
  },
  xai: {
    light: { solid: '#475569', gradient: ['#64748b', '#334155'] },
    dark: { solid: '#cbd5e1', gradient: ['#e2e8f0', '#94a3b8'] },
  },
  mistral: {
    light: { solid: '#d98200', gradient: ['#fbbf24', '#c96f00'] },
    dark: { solid: '#f5a623', gradient: ['#ffd166', '#d97706'] },
  },
  longcat: {
    light: { solid: '#16a34a', gradient: ['#4ade80', '#15803d'] },
    dark: { solid: '#29e154', gradient: ['#6ef08c', '#18b842'] },
  },
  hunyuan: {
    light: { solid: '#0052d9', gradient: ['#367eff', '#0042b3'] },
    dark: { solid: '#3b82ff', gradient: ['#6ea5ff', '#1664e8'] },
  },
  mimo: {
    light: { solid: '#f06400', gradient: ['#ff9447', '#d95300'] },
    dark: { solid: '#ff7a1a', gradient: ['#ffa65e', '#ea580c'] },
  },
  copilot: {
    light: { solid: '#7c3aed', gradient: ['#a78bfa', '#6d28d9'] },
    dark: { solid: '#9f7aea', gradient: ['#c4b5fd', '#7c3aed'] },
  },
  cursor: {
    light: { solid: '#525866', gradient: ['#788091', '#3f4552'] },
    dark: { solid: '#a3adbf', gradient: ['#c4ccda', '#7b8599'] },
  },
  openrouter: {
    light: { solid: '#9333ea', gradient: ['#c084fc', '#7e22ce'] },
    dark: { solid: '#b36dff', gradient: ['#d8b4fe', '#9333ea'] },
  },
  bedrock: {
    light: { solid: '#ca7a04', gradient: ['#f5b935', '#a86200'] },
    dark: { solid: '#f5b82e', gradient: ['#fdd96b', '#d48b06'] },
  },
  magpie: {
    light: { solid: '#c026d3', gradient: ['#e879f9', '#a21caf'] },
    dark: { solid: '#d946ef', gradient: ['#f0abfc', '#c026d3'] },
  },
  opencode: {
    light: { solid: '#4f46e5', gradient: ['#818cf8', '#4338ca'] },
    dark: { solid: '#818cf8', gradient: ['#a5b4fc', '#6366f1'] },
  },
};

export const USAGE_OTHER_PALETTE: UsageColorThemePair = {
  light: { solid: '#64748b', gradient: ['#a5afc0', '#64748b'] },
  dark: { solid: '#8b93a8', gradient: ['#b8c2d6', '#7c879c'] },
};

export const USAGE_TOTAL_PALETTE: UsageColorThemePair = {
  light: { solid: '#1677e5', gradient: ['#5aa9ff', '#1f6fe5'] },
  dark: { solid: '#3b9eff', gradient: ['#7cc0ff', '#2f8bff'] },
};

/**
 * Deterministic fallback palette for unmatched custom providers, models, and projects.
 * Selection is hashed by stable key so top charts and bottom leaderboards always match.
 */
export const USAGE_FALLBACK_PALETTES: readonly UsageColorThemePair[] = [
  {
    light: { solid: '#e5484d', gradient: ['#ff7b7f', '#d9383e'] },
    dark: { solid: '#ff6b70', gradient: ['#ff999c', '#e5484d'] },
  },
  {
    light: { solid: '#d98a00', gradient: ['#ffc74d', '#c77700'] },
    dark: { solid: '#f5b82e', gradient: ['#ffda70', '#d99100'] },
  },
  {
    light: { solid: '#16a34a', gradient: ['#5be08a', '#15803d'] },
    dark: { solid: '#3fd679', gradient: ['#7af0a2', '#22b85b'] },
  },
  {
    light: { solid: '#0d9488', gradient: ['#38d9c8', '#0f766e'] },
    dark: { solid: '#2dd4bf', gradient: ['#6ef0de', '#14b8a6'] },
  },
  {
    light: { solid: '#1677e5', gradient: ['#5aa9ff', '#1562c7'] },
    dark: { solid: '#45a2ff', gradient: ['#82c4ff', '#2a85f5'] },
  },
  {
    light: { solid: '#5755e6', gradient: ['#8685ff', '#4543d1'] },
    dark: { solid: '#7c7aff', gradient: ['#abaaff', '#5e5cf0'] },
  },
  {
    light: { solid: '#9333ea', gradient: ['#c278ff', '#7c22d4'] },
    dark: { solid: '#b56eff', gradient: ['#d6a6ff', '#9847f5'] },
  },
  {
    light: { solid: '#d92677', gradient: ['#f86aa8', '#bf1b64'] },
    dark: { solid: '#f4559c', gradient: ['#ff8bc0', '#db3580'] },
  },
  {
    light: { solid: '#ea6518', gradient: ['#ff9d5c', '#d45109'] },
    dark: { solid: '#ff8a42', gradient: ['#ffb380', '#e66a22'] },
  },
  {
    light: { solid: '#65a30d', gradient: ['#9fe038', '#4d7c0f'] },
    dark: { solid: '#8fd926', gradient: ['#b8f062', '#70b814'] },
  },
];

const WRAPPER_BRANDS = new Set<UsageBrandId>([
  'magpie',
  'opencode',
  'openrouter',
  'bedrock',
  'copilot',
  'cursor',
]);

const OTHER_KEYS = new Set(['__other__', '__unknown__', 'unknown', 'other']);

interface BrandMatcher {
  readonly id: UsageBrandId;
  readonly matchToken: (token: string) => boolean;
  readonly matchFull?: (normalized: string) => boolean;
}

/**
 * Ordered from most specific model-maker brands to wrapper/aggregator brands
 * so routed IDs like `magpie:prod:codex` or `gpt-5.4-codex` pick the concrete brand first.
 */
const BRAND_MATCHERS: readonly BrandMatcher[] = [
  { id: 'codex', matchToken: (t) => t === 'codex' || t.startsWith('codex') },
  {
    id: 'claude',
    matchToken: (t) =>
      t === 'claude' ||
      t.startsWith('claude') ||
      t === 'anthropic' ||
      t === 'cc' ||
      t === 'sonnet' ||
      t === 'opus' ||
      t === 'haiku',
  },
  {
    id: 'gemini',
    matchToken: (t) =>
      t === 'gemini' ||
      t.startsWith('gemini') ||
      t === 'google' ||
      t === 'vertex' ||
      t === 'gemma' ||
      t.startsWith('gemma'),
  },
  {
    id: 'openai',
    matchToken: (t) =>
      t === 'openai' ||
      t === 'chatgpt' ||
      /^gpt\d*[a-z]*$/.test(t) ||
      /^o[134]$/.test(t),
  },
  { id: 'deepseek', matchToken: (t) => t.startsWith('deepseek') },
  {
    id: 'qwen',
    matchToken: (t) =>
      t.startsWith('qwen') ||
      t.startsWith('qwq') ||
      t === 'dashscope' ||
      t === 'alibaba' ||
      t === 'bailian' ||
      t === 'tongyi',
  },
  { id: 'kimi', matchToken: (t) => t.startsWith('kimi') || t === 'moonshot' || t === 'moonshotai' },
  { id: 'minimax', matchToken: (t) => t.startsWith('minimax') || t.startsWith('abab') },
  {
    id: 'doubao',
    matchToken: (t) => t.startsWith('doubao') || t === 'volcengine' || t === 'ark' || t === 'seed',
  },
  {
    id: 'glm',
    matchToken: (t) => t.startsWith('glm') || t.startsWith('chatglm') || t === 'zhipu' || t === 'zhipuai' || t === 'zai',
    matchFull: (s) => s === 'z.ai' || s.endsWith('/z.ai'),
  },
  { id: 'xai', matchToken: (t) => t === 'xai' || t.startsWith('grok') || t === 'supergrok' },
  {
    id: 'mistral',
    matchToken: (t) =>
      t.startsWith('mistral') || t.startsWith('codestral') || t.startsWith('mixtral') || t.startsWith('pixtral'),
  },
  { id: 'longcat', matchToken: (t) => t.startsWith('longcat') },
  { id: 'hunyuan', matchToken: (t) => t.startsWith('hunyuan') || t === 'tencent' },
  { id: 'mimo', matchToken: (t) => t.startsWith('mimo') || t === 'xiaomi' },
  { id: 'copilot', matchToken: (t) => t === 'copilot' },
  { id: 'cursor', matchToken: (t) => t === 'cursor' },
  { id: 'openrouter', matchToken: (t) => t === 'openrouter' },
  { id: 'bedrock', matchToken: (t) => t === 'bedrock' },
  { id: 'magpie', matchToken: (t) => t === 'magpie' },
  { id: 'opencode', matchToken: (t) => t === 'opencode' },
];

function matchBrandInText(raw: string | null | undefined): UsageBrandId | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  const tokens = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  for (const matcher of BRAND_MATCHERS) {
    if (matcher.matchFull?.(normalized)) return matcher.id;
    if (tokens.some(matcher.matchToken)) return matcher.id;
  }
  return null;
}

/** Resolve a canonical brand ID from provider/model metadata; returns null for projects or unknown keys. */
export function resolveUsageBrandId(input: UsageSeriesColorInput): UsageBrandId | null {
  if (input.dimension === 'project') return null;

  const providerBrand = matchBrandInText(input.providerId);
  const keyBrand = matchBrandInText(input.key);
  const labelBrand = matchBrandInText(input.label);
  const modelBrand = keyBrand ?? labelBrand;

  if (input.dimension === 'model') {
    if (providerBrand && !WRAPPER_BRANDS.has(providerBrand)) {
      if (providerBrand === 'openai' && modelBrand === 'codex') return 'codex';
      return providerBrand;
    }
    return modelBrand ?? providerBrand;
  }

  if (providerBrand && !WRAPPER_BRANDS.has(providerBrand)) return providerBrand;
  if (modelBrand && !WRAPPER_BRANDS.has(modelBrand)) return modelBrand;
  return providerBrand ?? modelBrand;
}

/** Deterministic FNV-1a 32-bit hash mapped to the curated fallback palette. */
export function resolveUsageFallbackIndex(rawKey: string): number {
  const normalized = rawKey.trim().toLowerCase();
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % USAGE_FALLBACK_PALETTES.length;
}

/** Build a lookup from model ID -> provider ID so `groupBy="model"` chart series match model rows. */
export function buildModelProviderIndex(
  models: readonly Pick<UsageAnalyticsModelRow, 'id' | 'providerId'>[] | null | undefined,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (!models) return map;
  for (const row of models) {
    if (row.id && row.providerId && !map.has(row.id)) {
      map.set(row.id, row.providerId);
    }
  }
  return map;
}

/** Resolve the full semantic color record for a usage chart series or leaderboard row. */
export function resolveUsageSeriesColor(input: UsageSeriesColorInput): ResolvedUsageSeriesColor {
  const rawKey = input.key.trim();
  const normalizedKey = rawKey.toLowerCase();

  if (normalizedKey === 'total') {
    return {
      kind: 'total',
      brandId: null,
      fallbackIndex: null,
      cssVar: '--us-series-total',
      ...USAGE_TOTAL_PALETTE,
    };
  }

  if (!normalizedKey || OTHER_KEYS.has(normalizedKey)) {
    return {
      kind: 'other',
      brandId: null,
      fallbackIndex: null,
      cssVar: '--us-series-other',
      ...USAGE_OTHER_PALETTE,
    };
  }

  const brandId = resolveUsageBrandId(input);
  if (brandId) {
    return {
      kind: 'brand',
      brandId,
      fallbackIndex: null,
      cssVar: `--us-brand-${brandId}`,
      ...USAGE_BRAND_PALETTES[brandId],
    };
  }

  const fallbackIndex = resolveUsageFallbackIndex(rawKey || input.label || '');
  return {
    kind: 'fallback',
    brandId: null,
    fallbackIndex,
    cssVar: `--us-fallback-${fallbackIndex}`,
    ...USAGE_FALLBACK_PALETTES[fallbackIndex]!,
  };
}

/** Resolve theme-appropriate `{ solid, gradient }` colors for NSH native surfaces. */
export function resolveUsageSeriesSwatch(input: UsageSeriesColorInput, dark: boolean): UsageColorSwatch {
  const resolved = resolveUsageSeriesColor(input);
  return dark ? resolved.dark : resolved.light;
}

/** Resolve a theme-reactive CSS `var(...)` color expression for Web/UI surfaces. */
export function resolveUsageSeriesCssColor(input: UsageSeriesColorInput): string {
  const resolved = resolveUsageSeriesColor(input);
  return `var(${resolved.cssVar})`;
}
