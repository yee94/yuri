import path from 'node:path';

const PROVIDER_LABEL_MAP = new Map([
  ['claude', 'Claude'],
  ['anthropic', 'Claude'],
  ['codex', 'Codex'],
  ['openai', 'OpenAI'],
  ['gemini', 'Gemini'],
  ['google', 'Gemini'],
  ['deepseek', 'DeepSeek'],
  ['glm', 'GLM'],
  ['zhipu', 'GLM'],
  ['qwen', 'Qwen'],
  ['kimi', 'Kimi'],
  ['moonshot', 'Kimi'],
  ['minimax', 'MiniMax'],
  ['cursor', 'Cursor'],
  ['copilot', 'GitHub Copilot'],
  ['github-copilot', 'GitHub Copilot'],
  ['openrouter', 'OpenRouter'],
  ['xai', 'xAI'],
  ['grok', 'xAI'],
  ['mistral', 'Mistral'],
  ['bedrock', 'AWS Bedrock'],
  ['vertex', 'Vertex AI'],
  ['opencode', 'OpenCode'],
  ['magpie', 'Magpie'],
  ['unknown', 'Other'],
]);

function safeDecode(value) {
  if (typeof value !== 'string') return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function inferProviderFromModel(rawModel) {
  const lower = String(rawModel || '').toLowerCase();
  if (!lower) return null;
  if (lower.includes('claude') || lower.includes('sonnet') || lower.includes('opus') || lower.includes('haiku')) return 'claude';
  if (lower.includes('codex')) return 'codex';
  if (lower.includes('gpt-') || /^o[134](?:-|$)/.test(lower)) return 'openai';
  if (lower.includes('gemini')) return 'gemini';
  if (lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('glm')) return 'glm';
  if (lower.includes('qwen')) return 'qwen';
  if (lower.includes('kimi') || lower.includes('moonshot')) return 'kimi';
  if (lower.includes('minimax')) return 'minimax';
  if (lower.includes('grok')) return 'xai';
  if (lower.includes('mistral') || lower.includes('codestral')) return 'mistral';
  return null;
}

/**
 * Normalize raw OpenCode / Magpie / proxy provider IDs into clean, stable canonical provider IDs.
 * Examples:
 *  - "magpie-remote-magpie%2Fcodex" -> "codex"
 *  - "magpie-us%2Fgroup" + "group/cc-claude-opus-4.5" -> "claude"
 *  - "anthropic" -> "claude"
 *  - "github-copilot" -> "copilot"
 */
export function normalizeProviderId(rawProviderId, rawModelId = '') {
  const decoded = safeDecode(String(rawProviderId || '')).trim().toLowerCase();
  const inferred = inferProviderFromModel(rawModelId);

  if (!decoded) {
    return inferred || 'unknown';
  }

  // Handle Magpie-bridged provider identifiers: e.g. "magpie-remote-magpie/codex", "magpie-us/group"
  if (decoded.startsWith('magpie')) {
    const segments = decoded.split('/').map((s) => s.trim()).filter(Boolean);
    const tail = segments[segments.length - 1] || '';
    if (tail && !['group', 'default', 'remote', 'magpie', 'relay', 'proxy'].includes(tail)) {
      if (tail.includes('codex')) return 'codex';
      if (tail.includes('claude') || tail.includes('anthropic') || tail === 'cc') return 'claude';
      if (tail.includes('openai')) return 'openai';
      if (tail.includes('gemini') || tail.includes('google')) return 'gemini';
      if (tail.includes('cursor')) return 'cursor';
      if (tail.includes('copilot')) return 'copilot';
      if (tail.includes('deepseek')) return 'deepseek';
      if (tail.includes('glm') || tail.includes('zhipu')) return 'glm';
      if (tail.includes('qwen')) return 'qwen';
      if (tail.includes('kimi') || tail.includes('moonshot')) return 'kimi';
      if (tail.includes('minimax')) return 'minimax';
    }
    if (inferred) return inferred;
    return 'magpie';
  }

  if (decoded === 'anthropic' || decoded.includes('claude')) return 'claude';
  if (decoded === 'openai-codex' || decoded === 'codex') return 'codex';
  if (decoded === 'openai' || decoded.startsWith('openai-')) return inferred === 'codex' ? 'codex' : 'openai';
  if (decoded === 'google' || decoded === 'google-vertex' || decoded.includes('gemini')) return 'gemini';
  if (decoded === 'github-copilot' || decoded.includes('copilot')) return 'copilot';
  if (decoded === 'cursor' || decoded.startsWith('cursor-')) return 'cursor';
  if (decoded === 'deepseek' || decoded.startsWith('deepseek-')) return 'deepseek';
  if (decoded === 'zhipu' || decoded === 'zhipuai' || decoded === 'z.ai' || decoded === 'zai' || decoded.includes('glm')) return 'glm';
  if (decoded === 'qwen' || decoded === 'dashscope' || decoded === 'alibaba') return 'qwen';
  if (decoded === 'moonshot' || decoded === 'kimi' || decoded.includes('kimi')) return 'kimi';
  if (decoded === 'minimax' || decoded.startsWith('minimax-')) return 'minimax';
  if (decoded === 'openrouter') return 'openrouter';
  if (decoded === 'xai' || decoded.includes('grok')) return 'xai';
  if (decoded === 'mistral') return 'mistral';
  if (decoded.includes('bedrock')) return 'bedrock';
  if (decoded.includes('vertex')) return 'vertex';
  if (decoded === 'opencode') return inferred || 'opencode';

  // Strip prefix noise if formatted as "prefix/name"
  const lastSegment = decoded.split('/').filter(Boolean).pop() || decoded;
  return lastSegment.replace(/[^a-z0-9._-]/g, '') || inferred || 'unknown';
}

export function formatProviderLabel(providerId) {
  const key = String(providerId || 'unknown').toLowerCase();
  const mapped = PROVIDER_LABEL_MAP.get(key);
  if (mapped) return mapped;
  return key
    .split(/[-_./]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ') || 'Other';
}

/**
 * Normalize model IDs across proxy prefixes, context-window suffixes, and snapshot dates
 * so equivalent models aggregate cleanly.
 * Examples:
 *  - "group/cc-claude-sonnet-4-5-20250929" -> "claude-sonnet-4.5"
 *  - "codex/gpt-5.3-codex@1m" -> "gpt-5.3-codex"
 *  - "agy-cli/gemini-2.5-pro[200k]" -> "gemini-2.5-pro"
 */
export function normalizeModelId(rawModelId) {
  let value = safeDecode(String(rawModelId || '')).trim();
  if (!value) return 'unknown';

  // Strip routing prefixes like "group/cc-", "codex/", "cursor/", "agy-cli/", "anthropic/", "auto-"
  value = value.replace(/^(?:group\/cc-|group\/|codex\/|cursor\/|agy-cli\/|anthropic\/|openai\/|google\/|deepseek\/|openrouter\/|magpie\/)+/i, '');
  value = value.replace(/^auto-/i, '');

  // Strip bracketed or @ context/variant tags: [200k], [1m], @1m, :thinking
  value = value.replace(/\[[^\]]+\]/g, '');
  value = value.replace(/@[0-9a-z._-]+$/i, '');

  // Strip trailing compact 8-digit date snapshots (-20250929, -20260501, _20251022)
  value = value.replace(/[-_]20\d{6}$/, '');

  // Normalize Claude hyphenated minor versions like claude-sonnet-4-5 -> claude-sonnet-4.5
  value = value.replace(/(claude-(?:opus|sonnet|haiku)-)(\d+)-(\d+)(?=$|-)/i, '$1$2.$3');

  value = value.trim().replace(/^\/+|\/+$/g, '');
  return value || 'unknown';
}

export function formatProjectLabel(projectDir) {
  if (!projectDir || typeof projectDir !== 'string') return 'Unknown Workspace';
  const cleaned = projectDir.trim().replace(/[\\/]+$/, '');
  if (!cleaned) return 'Unknown Workspace';
  const base = path.basename(cleaned);
  return base || cleaned;
}

export function normalizeTimestampMs(raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
  // Detect epoch seconds vs milliseconds
  return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
}

export function floorToHourMs(tsMs) {
  return Math.floor(tsMs / 3600000) * 3600000;
}
