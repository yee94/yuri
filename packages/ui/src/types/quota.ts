export type QuotaProviderId =
  | `magpie:${string}`
  | 'openai'
  | 'codex'
  | 'cursor'
  | 'claude'
  | 'github-copilot'
  | 'github-copilot-addon'
  | 'google'
  | 'kimi-for-coding'
  | 'nano-gpt'
  | 'openrouter'
  | 'zai-coding-plan'
  | 'zhipuai-coding-plan'
  | 'minimax-coding-plan'
  | 'minimax-cn-coding-plan'
  | 'ollama-cloud'
  | 'wafer'
  | 'opencode-go'
  | 'xai';

export interface UsageWindow {
  usedPercent: number | null;
  remainingPercent: number | null;
  windowSeconds: number | null;
  resetAfterSeconds: number | null;
  resetAt: number | null;
  resetAtFormatted: string | null;
  resetAfterFormatted: string | null;
  valueLabel?: string | null;
  label?: string;
  accountName?: string;
  /** Distinguishes presentation groups when multiple accounts share a display name. */
  accountIndex?: number;
  /** Shared allowance a window draws on (Magpie's pool, e.g. "Gemini"). */
  pool?: string;
  disablePace?: boolean;
}

export interface UsageWindows {
  windows: Record<string, UsageWindow>;
}

interface ProviderUsage extends UsageWindows {
  /** Display identity returned with a single account's quota. */
  accountLabel?: string;
  models?: Record<string, UsageWindows>;
  accounts?: Array<UsageWindows & {
    id: string;
    name: string;
    user: string;
    plan: string;
    kind: string;
    from: string;
    balance: string;
    error?: string;
    readAt: number | null;
    stale: boolean;
    manualRefresh?: boolean;
  }>;
}

export interface ProviderResult {
  providerId: QuotaProviderId;
  providerName: string;
  ok: boolean;
  configured: boolean;
  error?: string;
  usage: ProviderUsage | null;
  fetchedAt: number;
  source?: 'magpie';
  sourceId?: string;
  upstreamProviderId?: string;
}
