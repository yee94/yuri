import { shake } from 'radashi';
import { projectTurnRecords } from '../ui/src/components/chat/lib/turns/projectTurnRecords';
import {
  type AssistantTpsInput,
  computeAssistantTps,
  computeAssistantTpsByStep,
  formatAssistantTps,
} from '../ui/src/components/chat/message/assistantTps';
import { deriveMessageRole } from '../ui/src/components/chat/message/messageRole';
import {
  type ContextCell,
  type ContextFocus,
  type ContextPart,
  type ContextPartKind,
  buildContextParts,
} from '../ui/src/components/layout/contextWindowMap';
import { getModelDisplayName } from '../ui/src/lib/modelDisplay';
import { normalizeModelIdentifier, parseModelIdentifier } from '../ui/src/lib/modelIdentifier';
import type { Message, Part } from '../ui/src/lib/opencode/v2-types';
import { computeCacheHitRate } from '../ui/src/stores/utils/tokenUtils';
import { normalizeSessionProjectionMessage } from '../ui/src/sync/context-usage-projection';
import { list, record, text, type Row } from './model';

export type DesktopContextMessage = {
  info: Message;
  parts: Part[];
};

export type DesktopContextTokenBreakdown = {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
};

export type DesktopContextProviderModel = {
  providerID: string;
  modelID: string;
  providerName: string;
  modelName: string;
  contextLimit: number | null;
};

export type DesktopContextUsageViewModel = {
  sessionTitle: string;
  messagesCount: number;
  userMessagesCount: number;
  assistantMessagesCount: number;
  createdAt: number | null;
  lastActivityAt: number | null;
  providerModel: DesktopContextProviderModel;
  tokenBreakdown: DesktopContextTokenBreakdown;
  cacheHitRate: ReturnType<typeof computeCacheHitRate>;
  totalAssistantCost: number;
  sessionTpsLabel: string | null;
  contextLimit: number | null;
  window: {
    used: number;
    parts: ContextPart[];
    requestTotals: number[];
    cache: { read: number; total: number } | null;
  };
};

export type DesktopContextChartColors = {
  system: string;
  files: string;
  results: string;
  chat: string;
  free: string;
  freeBorder: string;
  freeHatch: string;
  primary: string;
  primaryFill: string;
  limitLine: string;
  dotStroke: string;
};

export type ContextGridMetrics = {
  cols: number;
  rows: number;
  gap: number;
  cellSize: number;
  totalWidth: number;
  totalHeight: number;
};

const EMPTY_BREAKDOWN: DesktopContextTokenBreakdown = {
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
  total: 0,
};

function toNonNegativeNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

function safeDecodeURIComponent(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function formatProviderDisplayFallback(providerID: string): string {
  const decoded = safeDecodeURIComponent(providerID).trim();
  if (!decoded) return '-';
  if (/[A-Z]/.test(decoded) && !/[/_]/.test(decoded)) return decoded;
  const words = decoded
    .split(/[/\-_:\s]+/)
    .map(part => part.trim())
    .filter(Boolean);
  if (words.length === 0) return decoded;
  return words
    .map(word => (word.length <= 1 ? word.toUpperCase() : word[0]!.toUpperCase() + word.slice(1)))
    .join(' ');
}

function extractTokenBreakdown(message: DesktopContextMessage): DesktopContextTokenBreakdown {
  const tokenCandidate = (message.info as { tokens?: unknown }).tokens;
  const source =
    tokenCandidate !== undefined
      ? tokenCandidate
      : (message.parts.find(part => (part as { tokens?: unknown }).tokens !== undefined) as { tokens?: unknown } | undefined)?.tokens;

  if (typeof source === 'number') {
    return {
      ...EMPTY_BREAKDOWN,
      total: toNonNegativeNumber(source),
    };
  }
  if (!source || typeof source !== 'object') return EMPTY_BREAKDOWN;

  const breakdown = source as {
    input?: unknown;
    output?: unknown;
    reasoning?: unknown;
    total?: unknown;
    cache?: { read?: unknown; write?: unknown };
  };

  const input = toNonNegativeNumber(breakdown.input);
  const output = toNonNegativeNumber(breakdown.output);
  const reasoning = toNonNegativeNumber(breakdown.reasoning);
  const cacheRead = toNonNegativeNumber(breakdown.cache?.read);
  const cacheWrite = toNonNegativeNumber(breakdown.cache?.write);
  const summed = input + output + reasoning + cacheRead + cacheWrite;
  const total = summed > 0 ? summed : toNonNegativeNumber(breakdown.total);

  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    total,
  };
}

function normalizeLegacyContextMessage(sessionId: string, raw: Row): DesktopContextMessage | null {
  const legacyInfo = record(raw.info);
  if (text(legacyInfo.id) && Array.isArray(raw.parts)) {
    const info = {
      ...legacyInfo,
      sessionID: text(legacyInfo.sessionID) || sessionId,
      time: legacyInfo.time && typeof legacyInfo.time === 'object' ? legacyInfo.time : { created: 0 },
    } as Message;
    return { info, parts: raw.parts as Part[] };
  }
  if (!text(raw.type) && text(raw.id) && text(raw.role) && Array.isArray(raw.parts)) {
    const { parts, ...rest } = raw;
    const info = {
      ...rest,
      sessionID: text(rest.sessionID) || sessionId,
      time: rest.time && typeof rest.time === 'object' ? rest.time : { created: 0 },
    } as Message;
    return { info, parts: parts as Part[] };
  }
  return null;
}

/**
 * Normalize `/api/session/:id/message` payloads into WebView-compatible `{ info, parts }[]`.
 * Supports both OpenCode v2 projection records and legacy `{ info, parts }` entries.
 */
export function normalizeDesktopContextMessages(sessionId: string, payload: unknown): DesktopContextMessage[] {
  const rawItems = Array.isArray(payload)
    ? payload
    : Array.isArray(record(payload).data)
      ? (record(payload).data as unknown[])
      : [];

  const result: DesktopContextMessage[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = record(entry);
    const legacy = normalizeLegacyContextMessage(sessionId, raw);
    if (legacy) {
      result.push(legacy);
      continue;
    }
    const normalized = normalizeSessionProjectionMessage(sessionId, raw);
    if (!normalized) continue;
    // Preserve optional `system` prompt string on user messages for `buildContextParts`.
    if (typeof raw.system === 'string' && raw.system.length > 0) {
      (normalized.info as Message & { system?: string }).system = raw.system;
    }
    // Preserve wire `usage` object if `tokens` was not already mapped.
    if (!normalized.info.tokens && raw.usage && typeof raw.usage === 'object') {
      const usage = record(raw.usage);
      const cache = record(usage.cache);
      const mapped: NonNullable<Message['tokens']> = {
        ...(typeof usage.input === 'number' ? { input: usage.input } : {}),
        ...(typeof usage.output === 'number' ? { output: usage.output } : {}),
        ...(typeof usage.reasoning === 'number' ? { reasoning: usage.reasoning } : {}),
        ...(typeof cache.read === 'number' || typeof cache.write === 'number'
          ? {
              cache: {
                ...(typeof cache.read === 'number' ? { read: cache.read } : {}),
                ...(typeof cache.write === 'number' ? { write: cache.write } : {}),
              },
            }
          : {}),
      };
      if (Object.keys(mapped).length > 0) {
        normalized.info.tokens = mapped;
      }
    }
    result.push(normalized);
  }
  return result;
}

/** Count raw wire entries in a `/api/session/:id/message` response (before filtering control rows). */
export function countDesktopContextRawPageItems(payload: unknown): number {
  if (Array.isArray(payload)) return payload.length;
  const data = record(payload).data;
  return Array.isArray(data) ? data.length : 0;
}

function encodeDesktopContextCursor(cursor: string): string {
  if (!/^msg_[A-Za-z0-9_]+$/.test(cursor)) return cursor;
  const raw = JSON.stringify({ id: cursor, order: 'desc', direction: 'next' });
  const b64 =
    typeof btoa === 'function'
      ? btoa(raw)
      : Buffer.from(raw, 'utf8').toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Build OpenCode v2-compliant `/api/session/:id/message` query paths.
 * First page sends `order=desc`; subsequent cursor pages omit `order` (OpenCode v2 rejects `order` + `cursor`).
 */
export function buildDesktopContextMessagePagePath(
  sessionId: string,
  directory: string,
  options: { limit: number; cursor: string | null },
): string {
  const params: string[] = [];
  if (directory) params.push(`directory=${encodeURIComponent(directory)}`);
  params.push(`limit=${options.limit}`);
  if (options.cursor) {
    params.push(`cursor=${encodeURIComponent(encodeDesktopContextCursor(options.cursor))}`);
  } else {
    params.push('order=desc');
  }
  return `/api/session/${encodeURIComponent(sessionId)}/message?${params.join('&')}`;
}

/**
 * Combine descending-order `/api/session/:id/message` pages
 * into a single oldest-first, deduplicated message array.
 */
export function mergeDesktopContextDescPages(
  sessionId: string,
  descPages: readonly unknown[],
): DesktopContextMessage[] {
  const seen = new Set<string>();
  const reversedAll: DesktopContextMessage[] = [];
  for (let p = descPages.length - 1; p >= 0; p -= 1) {
    const normalized = normalizeDesktopContextMessages(sessionId, descPages[p]);
    for (let i = normalized.length - 1; i >= 0; i -= 1) {
      const msg = normalized[i]!;
      const id = msg.info.id;
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      reversedAll.push(msg);
    }
  }
  return reversedAll;
}

function providerModelPairs(provider: Row): Array<[string, Row]> {
  const rawModels = provider.models;
  if (Array.isArray(rawModels)) {
    return list(rawModels).map(m => [text(m.id) || text(m.modelID), m]);
  }
  return Object.entries(record(rawModels)).map(([key, val]) => [key, record(val)]);
}

function matchProviderRow(providers: Row[], providerID: string): Row | null {
  if (!providerID) return null;
  const decoded = safeDecodeURIComponent(providerID).trim();
  const lower = decoded.toLowerCase();
  for (const provider of providers) {
    const id = text(provider.id).trim();
    if (!id) continue;
    if (id === providerID || id === decoded) return provider;
    const idDecoded = safeDecodeURIComponent(id).trim();
    if (idDecoded === decoded || idDecoded.toLowerCase() === lower) return provider;
  }
  return null;
}

function matchModelRow(provider: Row | null, modelID: string): Row | null {
  if (!provider || !modelID) return null;
  const trimmedTarget = modelID.trim();
  const normalizedTarget = normalizeModelIdentifier(trimmedTarget);
  const parsedTarget = parseModelIdentifier(trimmedTarget);
  const slashIndex = trimmedTarget.indexOf('/');
  const strippedTarget = slashIndex > 0 ? trimmedTarget.slice(slashIndex + 1).trim() : '';
  const pairs = providerModelPairs(provider);

  for (const [fallbackKey, model] of pairs) {
    const id = (text(model.id) || text(model.modelID) || fallbackKey).trim();
    if (id === trimmedTarget || fallbackKey === trimmedTarget) return model;
  }
  if (normalizedTarget) {
    for (const [fallbackKey, model] of pairs) {
      const id = (text(model.id) || text(model.modelID) || fallbackKey).trim();
      const normalizedId = normalizeModelIdentifier(id);
      if (normalizedId && normalizedId === normalizedTarget) return model;
    }
  }
  const suffixCandidates = [parsedTarget?.modelId, strippedTarget].filter((v): v is string => Boolean(v));
  if (suffixCandidates.length > 0) {
    for (const [fallbackKey, model] of pairs) {
      const id = (text(model.id) || text(model.modelID) || fallbackKey).trim();
      if (suffixCandidates.includes(id) || suffixCandidates.includes(fallbackKey)) return model;
    }
  }
  return null;
}

export function resolveDesktopContextProviderModel(
  providers: Row[],
  providerID: string,
  modelID: string,
): DesktopContextProviderModel {
  const cleanProviderID = providerID.trim();
  const cleanModelID = modelID.trim();
  let provider = matchProviderRow(providers, cleanProviderID);
  let model = matchModelRow(provider, cleanModelID);

  if (!model && cleanModelID) {
    for (const candidate of providers) {
      const hit = matchModelRow(candidate, cleanModelID);
      if (hit) {
        if (!provider) provider = candidate;
        model = hit;
        break;
      }
    }
  }

  const rawLimit = model ? record(model.limit).context : undefined;
  const contextLimit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : null;
  const providerName =
    text(provider?.name).trim() ||
    (cleanProviderID ? formatProviderDisplayFallback(cleanProviderID) : '-');
  const modelName = model
    ? getModelDisplayName(model, cleanModelID)
    : cleanModelID
      ? getModelDisplayName({}, cleanModelID)
      : '-';

  return {
    providerID: cleanProviderID,
    modelID: cleanModelID,
    providerName,
    modelName,
    contextLimit,
  };
}

function extractMessageProviderModel(info: Message | null | undefined): { providerID: string; modelID: string } {
  if (!info) return { providerID: '', modelID: '' };
  const row = info as Message & { providerID?: unknown; modelID?: unknown; model?: { providerID?: unknown; modelID?: unknown; id?: unknown } };
  const modelObj = row.model && typeof row.model === 'object' ? row.model : undefined;
  const providerID = text(row.providerID ?? modelObj?.providerID).trim();
  const modelID = text(row.modelID ?? modelObj?.modelID ?? modelObj?.id).trim();
  return { providerID, modelID };
}

export function buildDesktopContextUsageViewModel(input: {
  session: Row | null;
  messages: DesktopContextMessage[];
  providers: Row[];
  showAssistantTps: boolean;
  untitledLabel: string;
}): DesktopContextUsageViewModel {
  const { session, messages, providers, showAssistantTps, untitledLabel } = input;

  const assistantMessages = messages.filter(entry => deriveMessageRole(entry.info).role === 'assistant');
  const userMessages = messages.filter(entry => deriveMessageRole(entry.info).isUser);
  const turnProjection = showAssistantTps ? projectTurnRecords(messages) : null;

  let contextMessage: DesktopContextMessage | null = null;
  for (let i = assistantMessages.length - 1; i >= 0; i -= 1) {
    const candidate = assistantMessages[i]!;
    if ((candidate.info as { clientRole?: unknown }).clientRole === 'compaction') continue;
    if (extractTokenBreakdown(candidate).total > 0) {
      contextMessage = candidate;
      break;
    }
  }

  const tokenBreakdown = contextMessage ? extractTokenBreakdown(contextMessage) : EMPTY_BREAKDOWN;
  const cacheHitRate = computeCacheHitRate({
    input: tokenBreakdown.input,
    cache: { read: tokenBreakdown.cacheRead, write: tokenBreakdown.cacheWrite },
  });

  const totalAssistantCost = assistantMessages.reduce((sum, message) => {
    const cost = toNonNegativeNumber((message.info as { cost?: unknown }).cost);
    return sum + cost;
  }, 0);

  const sessionTpsSteps: AssistantTpsInput[] = [];
  for (const turn of turnProjection?.turns ?? []) {
    const turnSteps = turn.assistantMessages.map(({ info }) => ({
      createdAt: info.time.created,
      streamedAt: info.time.streamed,
      outputTokens: info.tokens?.output,
      reasoningTokens: info.tokens?.reasoning,
    }));
    const turnRates = computeAssistantTpsByStep(turnSteps);
    const turnRate = turnRates[turnRates.length - 1] ?? null;
    if (turn.completionDisposition !== 'active' && turnRate !== null) {
      sessionTpsSteps.push(...turnSteps);
    }
  }
  const sessionTps = computeAssistantTps(sessionTpsSteps);
  const sessionTpsLabel = sessionTps !== null ? formatAssistantTps(sessionTps) : null;

  // Resolve active model identity: latest token-bearing assistant -> latest assistant -> latest user -> session metadata.
  let modelIdentity = extractMessageProviderModel(contextMessage?.info);
  if (!modelIdentity.modelID) {
    for (let i = assistantMessages.length - 1; i >= 0; i -= 1) {
      const candidate = extractMessageProviderModel(assistantMessages[i]?.info);
      if (candidate.modelID || candidate.providerID) {
        modelIdentity = candidate;
        break;
      }
    }
  }
  if (!modelIdentity.modelID) {
    for (let i = userMessages.length - 1; i >= 0; i -= 1) {
      const candidate = extractMessageProviderModel(userMessages[i]?.info);
      if (candidate.modelID || candidate.providerID) {
        modelIdentity = candidate;
        break;
      }
    }
  }
  if (!modelIdentity.modelID && session) {
    const sm = record(session.model);
    modelIdentity = {
      providerID: text(sm.providerID ?? session.providerID).trim(),
      modelID: text(sm.id ?? sm.modelID ?? session.modelID).trim(),
    };
  }

  const providerModel = resolveDesktopContextProviderModel(
    providers,
    modelIdentity.providerID,
    modelIdentity.modelID,
  );
  const sessionUsage = record(session?.contextUsage ?? session?.usage);
  const sessionUsageLimit =
    typeof sessionUsage.contextLimit === 'number' && Number.isFinite(sessionUsage.contextLimit) && sessionUsage.contextLimit > 0
      ? sessionUsage.contextLimit
      : null;
  const sessionUsageTotal =
    sessionUsage.pending !== true &&
    typeof sessionUsage.totalTokens === 'number' &&
    Number.isFinite(sessionUsage.totalTokens) &&
    sessionUsage.totalTokens > 0
      ? sessionUsage.totalTokens
      : 0;
  const contextLimit = providerModel.contextLimit ?? sessionUsageLimit;

  let systemPrompt = '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const entry = messages[i]!;
    if (deriveMessageRole(entry.info).isUser) {
      const candidate = (entry.info as { system?: unknown }).system;
      if (typeof candidate === 'string' && candidate.length > 0) {
        systemPrompt = candidate;
        break;
      }
    }
  }

  const requestTotals: number[] = [];
  for (const message of assistantMessages) {
    if ((message.info as { clientRole?: unknown }).clientRole === 'compaction') continue;
    const breakdown = extractTokenBreakdown(message);
    const prompt = breakdown.input + breakdown.cacheRead + breakdown.cacheWrite;
    if (prompt > 0) requestTotals.push(prompt);
  }
  const promptTokens = tokenBreakdown.input + tokenBreakdown.cacheRead + tokenBreakdown.cacheWrite;
  const measuredWindowUsed = promptTokens > 0 ? promptTokens + tokenBreakdown.output : tokenBreakdown.total;
  const windowUsed = measuredWindowUsed > 0 ? measuredWindowUsed : sessionUsageTotal;
  const windowParts = buildContextParts(messages, {
    used: windowUsed,
    firstRequestInput: requestTotals[0] ?? 0,
    systemPrompt,
  });
  const windowCache = cacheHitRate.hasInput ? { read: tokenBreakdown.cacheRead, total: promptTokens } : null;

  const sessionTime = record(session?.time);
  const rawSessionCreated = typeof sessionTime.created === 'number' && Number.isFinite(sessionTime.created) && sessionTime.created > 0
    ? sessionTime.created
    : null;
  const firstMessageTs = messages[0]?.info?.time?.created;
  const validFirstTs = typeof firstMessageTs === 'number' && Number.isFinite(firstMessageTs) && firstMessageTs > 0 ? firstMessageTs : null;
  const lastMessageTs = messages.length > 0 ? messages[messages.length - 1]?.info?.time?.created : null;
  const validLastTs = typeof lastMessageTs === 'number' && Number.isFinite(lastMessageTs) && lastMessageTs > 0 ? lastMessageTs : null;

  return {
    sessionTitle: text(session?.title).trim() || untitledLabel,
    messagesCount: messages.length,
    userMessagesCount: userMessages.length,
    assistantMessagesCount: assistantMessages.length,
    createdAt: rawSessionCreated ?? validFirstTs,
    lastActivityAt: validLastTs ?? rawSessionCreated,
    providerModel,
    tokenBreakdown,
    cacheHitRate,
    totalAssistantCost,
    sessionTpsLabel: sessionTpsLabel && sessionTpsLabel.length > 0 ? sessionTpsLabel : null,
    contextLimit,
    window: {
      used: windowUsed,
      parts: windowParts,
      requestTotals,
      cache: windowCache,
    },
  };
}

export function formatDesktopContextNumber(value: number, locale: string): string {
  try {
    return value.toLocaleString(locale);
  } catch {
    return String(value);
  }
}

export function formatDesktopContextMoney(value: number, locale: string): string {
  const safe = Number.isFinite(value) && value > 0 ? value : 0;
  const digits = safe > 0 && safe < 0.01 ? 4 : 2;
  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(safe);
  } catch {
    return `$${safe.toFixed(digits)}`;
  }
}

export function extractDesktopContextNextCursor(payload: unknown): string | null {
  const body = record(payload);
  const cursorObj = record(body.cursor);
  const next = text(cursorObj.next) || (typeof body.cursor === 'string' ? body.cursor : '');
  const trimmed = next.trim();
  return trimmed || null;
}

export function formatDesktopContextDateTime(
  timestamp: number | null,
  locale: string,
  preference: '12h' | '24h' | 'auto' | 'system' | null | undefined = 'auto',
): string | null {
  if (!timestamp || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  const hour12 = preference === '12h' ? true : preference === '24h' ? false : undefined;
  try {
    return new Intl.DateTimeFormat(locale, shake({
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12,
    })).format(new Date(timestamp));
  } catch {
    return new Date(timestamp).toLocaleString();
  }
}

export function desktopContextChartColors(
  dark: boolean,
  primary: string,
  elevated: string,
): DesktopContextChartColors {
  return dark
    ? {
        system: '#5AA9D9',
        files: '#81AF6C',
        results: '#C2974D',
        chat: '#D8886D',
        free: 'rgba(255, 255, 255, 0.075)',
        freeBorder: 'rgba(255, 255, 255, 0.11)',
        freeHatch: 'rgba(255, 255, 255, 0.055)',
        primary,
        primaryFill: 'rgba(76, 157, 243, 0.16)',
        limitLine: 'rgba(255, 255, 255, 0.14)',
        dotStroke: elevated,
      }
    : {
        system: '#2B7EC2',
        files: '#3B9459',
        results: '#CC7722',
        chat: '#C44D47',
        free: 'rgba(15, 23, 42, 0.07)',
        freeBorder: 'rgba(15, 23, 42, 0.10)',
        freeHatch: 'rgba(15, 23, 42, 0.05)',
        primary,
        primaryFill: 'rgba(0, 114, 195, 0.14)',
        limitLine: 'rgba(15, 23, 42, 0.14)',
        dotStroke: elevated,
      };
}

export function partColor(colors: DesktopContextChartColors, kind: ContextPartKind | 'free'): string {
  if (kind === 'free') return colors.free;
  return colors[kind];
}

export function computeContextGridMetrics(width: number, narrow: boolean): ContextGridMetrics {
  const cols = narrow ? 25 : 50;
  const rows = narrow ? 16 : 8;
  const gap = 2;
  const safeWidth = Math.max(cols * 4, Math.floor(width));
  const cellSize = Math.max(3, (safeWidth - gap * (cols - 1)) / cols);
  const totalWidth = cols * cellSize + gap * (cols - 1);
  const totalHeight = rows * cellSize + gap * (rows - 1);
  return { cols, rows, gap, cellSize, totalWidth, totalHeight };
}

export function hitTestContextGridCell(
  x: number,
  y: number,
  metrics: ContextGridMetrics,
  cells: readonly ContextCell[],
): { index: number; cell: ContextCell } | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) return null;
  const pitch = metrics.cellSize + metrics.gap;
  if (pitch <= 0) return null;
  const col = Math.floor(x / pitch);
  const row = Math.floor(y / pitch);
  if (col < 0 || col >= metrics.cols || row < 0 || row >= metrics.rows) return null;
  const index = row * metrics.cols + col;
  if (index < 0 || index >= cells.length) return null;
  return { index, cell: cells[index] ?? null };
}

export function buildContextGridSvg(
  cells: readonly ContextCell[],
  parts: readonly ContextPart[],
  focus: ContextFocus,
  colors: DesktopContextChartColors,
  metrics: ContextGridMetrics,
): string {
  const { cols, gap, cellSize, totalWidth, totalHeight } = metrics;
  const partMap = new Map<ContextPartKind, ContextPart>();
  for (const part of parts) partMap.set(part.kind, part);

  const rects: string[] = [];
  const radius = Math.min(2, cellSize * 0.28);
  const pitch = cellSize + gap;

  for (let index = 0; index < cells.length; index += 1) {
    const cell = cells[index];
    const col = index % cols;
    const row = Math.floor(index / cols);
    const x = (col * pitch).toFixed(2);
    const y = (row * pitch).toFixed(2);
    const size = cellSize.toFixed(2);

    if (!cell) {
      const dimmed = focus !== null && !(focus.type === 'part' && focus.kind === 'free');
      const opacity = dimmed ? '0.16' : '1';
      rects.push(
        `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="${radius.toFixed(2)}" fill="${colors.free}" fill-opacity="${opacity}" />`,
      );
      continue;
    }

    const item = partMap.get(cell.kind)?.items[cell.item] ?? null;
    const dimmed =
      focus !== null &&
      (focus.type === 'part'
        ? focus.kind !== cell.kind
        : focus.type === 'item'
          ? !(focus.kind === cell.kind && focus.id === item?.id)
          : true);
    const opacity = dimmed ? '0.16' : '1';
    rects.push(
      `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="${radius.toFixed(2)}" fill="${colors[cell.kind]}" fill-opacity="${opacity}" />`,
    );
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth.toFixed(1)}" height="${totalHeight.toFixed(1)}" viewBox="0 0 ${totalWidth.toFixed(1)} ${totalHeight.toFixed(1)}">${rects.join('')}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function buildContextSparklineSvg(
  series: readonly number[],
  limit: number | null,
  colors: { line: string; area: string; limitLine: string; dotStroke: string },
  width = 240,
  height = 34,
): string {
  const pad = 4;
  const peak = Math.max(...series, 1);
  const top = limit && peak > limit * 0.6 ? Math.max(limit, peak) : peak * 1.2;
  const x = (index: number) =>
    series.length < 2 ? width / 2 : pad + (index / (series.length - 1)) * (width - pad * 2);
  const y = (value: number) => height - pad - (value / top) * (height - pad * 2);
  const points = series.map((value, index) => `${x(index).toFixed(1)},${y(value).toFixed(1)}`);
  const last = series.length - 1;
  const limitLine =
    limit && limit <= top
      ? `<line x1="0" x2="${width}" y1="${y(limit).toFixed(1)}" y2="${y(limit).toFixed(1)}" stroke="${colors.limitLine}" stroke-width="1" stroke-dasharray="2 3" />`
      : '';
  const areaPath =
    points.length > 0
      ? `<path d="M${points[0]} L${points.slice(1).join(' L')} L${x(last).toFixed(1)},${height} L${x(0).toFixed(1)},${height} Z" fill="${colors.area}" />`
      : '';
  const line =
    points.length > 0
      ? `<polyline points="${points.join(' ')}" fill="none" stroke="${colors.line}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />`
      : '';
  const dot =
    series.length > 0
      ? `<circle cx="${x(last).toFixed(1)}" cy="${y(series[last]!).toFixed(1)}" r="3.2" fill="${colors.line}" stroke="${colors.dotStroke}" stroke-width="1.5" />`
      : '';

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${limitLine}${areaPath}${line}${dot}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function roundedRectPath(x: number, y: number, w: number, h: number, r: number): string {
  return `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(w - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}v${-(h - 2 * r)}a${r} ${r} 0 0 1 ${r} ${-r}z`;
}

export function buildContextLookIconSvg(kind: 'map' | 'grid', color: string): string {
  const path =
    kind === 'map'
      ? `${roundedRectPath(1.5, 2, 5.5, 12, 1.6)}${roundedRectPath(8.5, 2, 6, 6.5, 1.6)}${roundedRectPath(8.5, 10, 6, 4, 1.4)}`
      : [2, 6.5, 11]
          .flatMap(y => [2, 6.5, 11].map(x => roundedRectPath(x, y, 3, 3, 0.8)))
          .join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 16 16" fill="${color}"><path d="${path}" /></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function buildContextFreeHatchSvg(stroke: string, width: number, height: number): string {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs><pattern id="h" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)"><line x1="0" y1="0" x2="0" y2="8" stroke="${stroke}" stroke-width="1.5" /></pattern></defs><rect width="${w}" height="${h}" fill="url(#h)" /></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
