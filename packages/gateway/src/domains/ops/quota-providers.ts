import { guard } from 'radashi';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

type Json = Record<string, any>;

export type ProviderCredentials = Record<string, Json>;

export interface QuotaDeps {
  readonly fetchImpl: typeof fetch;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  /** Host-only. Results are never serialized to a client. */
  readonly readCredentials: () => Promise<ProviderCredentials>;
  readonly readManaged: (providerId: string) => Record<string, string> | null;
  readonly writeManaged: (providerId: string, value: Record<string, string>) => void;
}

export interface QuotaProvider {
  readonly id: string;
  readonly name: string;
  readonly isConfigured: () => Promise<boolean>;
  readonly fetchQuota: () => Promise<Json>;
}

const num = (value: unknown): number | null => {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
// Only project the display identity from the quota response, never the credential entry.
function accountLabel(payload: Json) {
  const label = str(payload.email) ?? str(payload.login);
  return label ? { accountLabel: label } : {};
}
const timestamp = (value: unknown): number | null => {
  if (typeof value === 'number') return value && value < 1e12 ? value * 1000 : value || null;
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
};
const clamp = (value: number) => Math.max(0, Math.min(100, value));
const percentLeft = (total: number | null, remaining: number | null) =>
  total && remaining !== null ? clamp(100 - (remaining / total) * 100) : null;
const money = (value: number) => value.toFixed(2);
const windowLabel = (seconds: number | null) => {
  if (!seconds) return 'tokens';
  if (seconds % 86400 === 0) return seconds === 7 * 86400 ? 'weekly' : `${seconds / 86400}d`;
  return seconds % 3600 === 0 ? `${seconds / 3600}h` : `${seconds}s`;
};

export function usageWindow(input: {
  usedPercent: number | null;
  windowSeconds?: number | null;
  resetAt?: number | null;
  valueLabel?: string | null;
}) {
  const resetAt = input.resetAt ?? null;
  const date = resetAt === null ? null : new Date(resetAt);
  const formatted = !date || !Number.isFinite(date.getTime())
    ? null
    : date.toDateString() === new Date().toDateString()
      ? date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
      : date.toLocaleString(undefined, { month: 'short', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit' });
  return {
    usedPercent: input.usedPercent,
    remainingPercent: input.usedPercent === null ? null : Math.max(0, 100 - input.usedPercent),
    windowSeconds: input.windowSeconds ?? null,
    resetAfterSeconds: resetAt === null ? null : Math.max(0, Math.floor((resetAt - Date.now()) / 1000)),
    resetAt,
    resetAtFormatted: formatted,
    resetAfterFormatted: formatted,
    ...(input.valueLabel ? { valueLabel: input.valueLabel } : {}),
  };
}

export function quotaResult(providerId: string, providerName: string, fields: Json) {
  return { providerId, providerName, usage: null, ...fields, fetchedAt: Date.now() };
}

const readJson = (file: string): Json | null => {
  return guard(() => JSON.parse(fs.readFileSync(file, 'utf8')) as Json) ?? null;
};

async function getJson(deps: QuotaDeps, url: string, init: RequestInit = {}): Promise<Json> {
  const response = await deps.fetchImpl(url, { signal: AbortSignal.timeout(15_000), ...init });
  // Upstream bodies can echo request headers, so only the status is surfaced.
  if (!response.ok) throw new Error(`API error: ${response.status}`);
  return (await response.json()) as Json;
}

const bearer = (token: string, extra: Record<string, string> = {}) => ({
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra },
});

/** Provider whose secret lives in the active OpenCode credential store. */
function keyedProvider(
  deps: QuotaDeps,
  id: string,
  name: string,
  aliases: string[],
  fields: Array<'access' | 'key' | 'token'>,
  load: (secret: string, entry: Json) => Promise<Json>,
): QuotaProvider {
  const resolve = async () => {
    const auth = await deps.readCredentials();
    const entry = aliases.map((alias) => auth[alias]).find(Boolean);
    const secret = fields.map((field) => str(entry?.[field])).find(Boolean);
    return secret ? { secret, entry: entry! } : null;
  };
  return {
    id,
    name,
    isConfigured: async () => Boolean(await resolve()),
    fetchQuota: async () => {
      const found = await resolve();
      if (!found) return quotaResult(id, name, { ok: false, configured: false, error: 'Not configured' });
      const usage = await load(found.secret, found.entry);
      return quotaResult(id, name, { ok: true, configured: true, usage });
    },
  };
}

const oauth: Array<'access' | 'token'> = ['access', 'token'];
const apiKey: Array<'key' | 'token'> = ['key', 'token'];

function claude(deps: QuotaDeps) {
  return keyedProvider(deps, 'claude', 'Claude', ['anthropic', 'claude'], oauth, async (token) => {
    const payload = await getJson(deps, 'https://api.anthropic.com/api/oauth/usage', {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
    });
    const windows: Json = {};
    for (const [label, field] of [['5h', 'five_hour'], ['7d', 'seven_day'], ['7d-sonnet', 'seven_day_sonnet'], ['7d-opus', 'seven_day_opus']] as const) {
      const value = payload[field];
      if (value) windows[label] = usageWindow({ usedPercent: num(value.utilization), resetAt: timestamp(value.resets_at) });
    }
    return { windows, ...accountLabel(payload) };
  });
}

function codex(deps: QuotaDeps) {
  return keyedProvider(deps, 'codex', 'Codex', ['openai', 'codex', 'chatgpt'], oauth, async (token, entry) => {
    const payload = await getJson(
      deps,
      'https://chatgpt.com/backend-api/wham/usage',
      bearer(token, str(entry.accountId) ? { 'ChatGPT-Account-Id': entry.accountId } : {}),
    );
    const windows: Json = {};
    for (const value of [payload.rate_limit?.primary_window, payload.rate_limit?.secondary_window]) {
      if (!value) continue;
      const seconds = num(value.limit_window_seconds);
      windows[windowLabel(seconds)] = usageWindow({ usedPercent: num(value.used_percent), windowSeconds: seconds, resetAt: timestamp(value.reset_at) });
    }
    if (payload.credits) {
      const balance = num(payload.credits.balance);
      windows.credits_balance = usageWindow({
        usedPercent: null,
        valueLabel: payload.credits.unlimited ? 'Unlimited' : balance === null ? null : `$${money(balance)}`,
      });
    }
    return { windows, ...accountLabel(payload) };
  });
}

function copilot(deps: QuotaDeps, id: string, name: string, premiumOnly: boolean) {
  return keyedProvider(deps, id, name, ['github-copilot', 'copilot'], oauth, async (token) => {
    const payload = await getJson(deps, 'https://api.github.com/copilot_internal/user', {
      headers: { Authorization: `token ${token}`, Accept: 'application/json', 'Editor-Version': 'vscode/1.96.2', 'X-Github-Api-Version': '2025-04-01' },
    });
    const resetAt = timestamp(payload.quota_reset_date);
    const windows: Json = {};
    for (const [label, field] of [['chat', 'chat'], ['completions', 'completions'], ['premium', 'premium_interactions']] as const) {
      const snapshot = payload.quota_snapshots?.[field];
      if (!snapshot) continue;
      const total = num(snapshot.entitlement);
      const remaining = num(snapshot.remaining);
      windows[label] = usageWindow({
        usedPercent: percentLeft(total, remaining),
        resetAt,
        valueLabel: total !== null && remaining !== null ? `${remaining.toFixed(0)} / ${total.toFixed(0)} left` : null,
      });
    }
    return { windows: premiumOnly && windows.premium ? { premium: windows.premium } : windows, ...accountLabel(payload) };
  });
}

function kimi(deps: QuotaDeps) {
  const units: Record<string, [string, number]> = { TIME_UNIT_MINUTE: ['m', 60], TIME_UNIT_HOUR: ['h', 3600], TIME_UNIT_DAY: ['d', 86400] };
  return keyedProvider(deps, 'kimi-for-coding', 'Kimi for Coding', ['kimi-for-coding', 'kimi'], apiKey, async (key) => {
    const payload = await getJson(deps, 'https://api.kimi.com/coding/v1/usages', bearer(key));
    const windows: Json = {};
    if (payload.usage) {
      windows.weekly = usageWindow({
        usedPercent: percentLeft(num(payload.usage.limit), num(payload.usage.remaining)),
        resetAt: timestamp(payload.usage.resetTime),
      });
    }
    for (const limit of Array.isArray(payload.limits) ? payload.limits : []) {
      const duration = num(limit?.window?.duration);
      const unit = units[limit?.window?.timeUnit];
      const seconds = duration && unit ? duration * unit[1] : null;
      const raw = duration && unit ? `${duration}${unit[0]}` : 'limit';
      windows[seconds === 5 * 3600 ? `Rate Limit (${raw})` : raw] = usageWindow({
        usedPercent: percentLeft(num(limit?.detail?.limit), num(limit?.detail?.remaining)),
        windowSeconds: seconds,
        resetAt: timestamp(limit?.detail?.resetTime),
      });
    }
    return { windows };
  });
}

function nanoGpt(deps: QuotaDeps) {
  return keyedProvider(deps, 'nano-gpt', 'NanoGPT', ['nano-gpt', 'nanogpt', 'nano_gpt'], apiKey, async (key) => {
    const payload = await getJson(deps, 'https://nano-gpt.com/api/subscription/v1/usage', bearer(key));
    const state = payload.state ?? 'active';
    const windows: Json = {};
    for (const label of ['daily', 'monthly'] as const) {
      const value = payload[label];
      if (!value) continue;
      const used = num(value.used);
      const limit = num(value.limit ?? value.limits?.[label]);
      windows[label] = usageWindow({
        usedPercent: typeof value.percentUsed === 'number'
          ? clamp(value.percentUsed * 100)
          : used !== null && limit ? clamp((used / limit) * 100) : null,
        windowSeconds: label === 'daily' ? 86400 : null,
        resetAt: timestamp(value.resetAt ?? (label === 'monthly' ? payload.period?.currentPeriodEnd : null)),
        valueLabel: state !== 'active' ? `(${state})` : null,
      });
    }
    return { windows };
  });
}

function openRouter(deps: QuotaDeps) {
  return keyedProvider(deps, 'openrouter', 'OpenRouter', ['openrouter'], apiKey, async (key) => {
    const payload = await getJson(deps, 'https://openrouter.ai/api/v1/credits', bearer(key));
    const total = num(payload.data?.total_credits);
    const used = num(payload.data?.total_usage);
    const valueLabel = total !== null && used !== null ? `$${money(Math.max(0, total - used))} left · $${money(used)} spent` : null;
    return { windows: { credits: usageWindow({ usedPercent: null, valueLabel }) } };
  });
}

function glm(deps: QuotaDeps, id: string, name: string, aliases: string[], url: string, zhipu: boolean) {
  return keyedProvider(deps, id, name, aliases, apiKey, async (key) => {
    const payload = await getJson(deps, url, bearer(key));
    const limits: Json[] = Array.isArray(payload.data?.limits) ? payload.data.limits : [];
    const windows: Json = {};
    const add = (limit: Json, label: string, seconds: number | null) => {
      windows[label] = usageWindow({
        usedPercent: typeof limit.percentage === 'number' ? limit.percentage : null,
        windowSeconds: seconds,
        resetAt: timestamp(limit.nextResetTime),
      });
    };
    const tokens = limits.find((l) => l?.type === 'TOKENS_LIMIT');
    if (tokens) {
      const seconds = tokens.unit === 3 && tokens.number ? 3600 * tokens.number : null;
      add(tokens, zhipu ? 'Tokens' : windowLabel(seconds), seconds);
    }
    const tools = zhipu ? limits.find((l) => l?.type === 'TIME_LIMIT') : undefined;
    if (tools) add(tools, 'MCP Tools', 30 * 86400);
    return { windows };
  });
}

function minimax(deps: QuotaDeps, id: string, name: string, tokenPlanUrl: string, codingPlanUrl: string) {
  const read = async (url: string, key: string) => {
    return (await guard(async () => {
      const payload = await getJson(deps, url, bearer(key));
      if (payload.base_resp && payload.base_resp.status_code !== 0) return null;
      return Array.isArray(payload.model_remains) && payload.model_remains.length ? payload : null;
    })) ?? null;
  };
  return keyedProvider(deps, id, name, [id], apiKey, async (key) => {
    let tokenPlan = true;
    let payload = await read(tokenPlanUrl, key);
    if (!payload) {
      tokenPlan = false;
      payload = await read(codingPlanUrl, key);
    }
    if (!payload) throw new Error('API returned no usable quota data');
    const models: Json[] = payload.model_remains;
    const model =
      models.find((m) => /^minimax-m/i.test(m?.model_name ?? '') && (num(m.current_interval_total_count) ?? 0) > 0) ??
      models.find((m) => ['general', 'chat', 'text'].includes(String(m?.model_name).toLowerCase())) ??
      models.find((m) => typeof m?.current_interval_remaining_percent === 'number') ??
      models[0]!;
    const build = (prefix: 'interval' | 'weekly', startKey: string, endKey: string, remainsKey: string) => {
      const total = num(model[`current_${prefix}_total_count`]);
      const usage = num(model[`current_${prefix}_usage_count`]);
      const remaining = num(model[`current_${prefix}_remaining_percent`]);
      const start = timestamp(model[startKey]);
      const end = timestamp(model[endKey]);
      const remains = num(model[remainsKey]);
      let usedPercent: number | null = null;
      if (remaining !== null) usedPercent = 100 - clamp(remaining);
      // Token plans report the remaining count in the usage field.
      else if (total && usage !== null) usedPercent = clamp(((tokenPlan ? Math.max(0, total - usage) : usage) / total) * 100);
      return usageWindow({
        usedPercent,
        windowSeconds: start && end && end > start ? Math.floor((end - start) / 1000) : remains && remains > 0 ? Math.floor(remains / 1000) : null,
        resetAt: end,
      });
    };
    const windows: Json = { '5h': build('interval', 'start_time', 'end_time', 'remains_time') };
    // Status 3 means the plan tier has no weekly window.
    if (
      num(model.current_weekly_status) !== 3 &&
      (num(model.current_weekly_remaining_percent) !== null || (num(model.current_weekly_total_count) ?? 0) > 0)
    ) {
      windows.weekly = build('weekly', 'weekly_start_time', 'weekly_end_time', 'weekly_remains_time');
    }
    return { windows };
  });
}

function wafer(deps: QuotaDeps) {
  return keyedProvider(deps, 'wafer', 'Wafer.ai', ['wafer', 'wafer-ai', 'wafer_ai', 'wafer.ai'], apiKey, async (key) => {
    const payload = await getJson(deps, 'https://pass.wafer.ai/v1/inference/quota', {
      headers: { Authorization: `Bearer ${key}`, 'Accept-Encoding': 'identity' },
    });
    const remaining = num(payload.remaining_included_requests);
    const limit = num(payload.included_request_limit);
    const overage = num(payload.overage_request_count);
    const used = num(payload.current_period_used_percent);
    if (remaining === null && limit === null && overage === null && used === null) throw new Error('No quota data in response');
    const start = timestamp(payload.window_start);
    const end = timestamp(payload.window_end);
    const seconds = start !== null && end !== null ? Math.round((end - start) / 1000) : 5 * 3600;
    const hasOverage = (overage ?? 0) > 0;
    const parts = remaining !== null && limit !== null
      ? [str(payload.plan_tier), `${remaining} / ${limit} left`, hasOverage ? `+${overage} overage` : null].filter(Boolean)
      : [];
    return {
      windows: {
        [windowLabel(seconds)]: usageWindow({
          usedPercent: hasOverage ? Math.max(0, used ?? 0) : clamp(used ?? 0),
          windowSeconds: seconds,
          resetAt: end,
          valueLabel: parts.join(' · ') || null,
        }),
      },
    };
  });
}

async function dashboardHtml(deps: QuotaDeps, label: string, url: string, headers: Record<string, string>) {
  const response = await deps.fetchImpl(url, {
    headers: { ...headers, 'User-Agent': 'Yuri quota provider' },
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400)) {
    throw new Error(`${label} authentication failed`);
  }
  if (!response.ok) throw new Error(`${label} returned HTTP ${response.status}`);
  return response.text();
}

export async function fetchOllamaUsage(deps: QuotaDeps, credential: Record<string, string>) {
  const html = await dashboardHtml(deps, 'Ollama Cloud', 'https://ollama.com/settings', { Cookie: credential.cookie! });
  const windows: Json = {};
  for (const [label, pattern] of [['session', /Session\s+usage[^0-9]*([0-9.]+)%/i], ['weekly', /Weekly\s+usage[^0-9]*([0-9.]+)%/i]] as const) {
    const match = html.match(pattern);
    if (match) windows[label] = usageWindow({ usedPercent: num(match[1]) });
  }
  const premium = html.match(/Premium[^0-9]*([0-9]+)\s*\/\s*([0-9]+)/i);
  if (premium) {
    const used = Number(premium[1]);
    const total = Number(premium[2]);
    windows.premium = usageWindow({ usedPercent: total ? clamp((used / total) * 100) : null, valueLabel: `${used} / ${total}` });
  }
  if (!Object.keys(windows).length) throw new Error('Ollama Cloud usage data could not be parsed');
  return windows;
}

export async function fetchOpenCodeGoDashboard(deps: QuotaDeps, credential: Record<string, string>) {
  const html = await dashboardHtml(
    deps,
    'OpenCode Go',
    `https://opencode.ai/workspace/${encodeURIComponent(credential.workspaceId!)}/go`,
    { Accept: 'text/html,application/xhtml+xml', Cookie: `auth=${credential.authCookie}` },
  );
  const normalized = html.replaceAll('&quot;', '"').replaceAll('&#34;', '"').replaceAll('\\u0022', '"').replaceAll('\\"', '"');
  const windows: Json = {};
  for (const [label, field] of [['5h', 'rollingUsage'], ['weekly', 'weeklyUsage'], ['monthly', 'monthlyUsage']] as const) {
    const block = normalized.match(new RegExp(`["']?${field}["']?\\s*:\\s*(?:\\$R\\[\\d+\\]\\s*=\\s*)?\\{([^{}]*)\\}`, 's'))?.[1];
    const capture = (name: string) => num(block?.match(new RegExp(`["']?${name}["']?\\s*:\\s*["']?(-?\\d+(?:\\.\\d+)?)`))?.[1]);
    const used = capture('usagePercent');
    const reset = capture('resetInSec');
    if (used !== null && reset !== null) {
      windows[label] = usageWindow({ usedPercent: clamp(used), resetAt: Date.now() + Math.max(0, reset) * 1000 });
    }
  }
  if (!Object.keys(windows).length) throw new Error('OpenCode Go usage data could not be parsed');
  return windows;
}

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

async function openCodeGoKeyUsage(deps: QuotaDeps, key: string) {
  // The Go gateway rejects requests that name no session, so a fresh OpenCode-shaped id is sent.
  const stamp = ~(BigInt(Date.now()) * 0x1000n) & 0xffffffffffffn;
  const session = `ses_${stamp.toString(16).padStart(12, '0')}${Array.from(crypto.getRandomValues(new Uint8Array(14)), (b) => BASE62[b % 62]).join('')}`;
  const response = await deps.fetchImpl('https://opencode.ai/zen/go/v1/usage', {
    headers: { Accept: 'application/json', Authorization: `Bearer ${key}`, 'x-opencode-session': session, 'x-opencode-session-id': session, 'User-Agent': 'Yuri quota provider' },
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 401) throw new Error('OpenCode Go did not accept this API key');
  if (response.status === 403) {
    throw new Error('This API key has no OpenCode Go subscription; Go belongs to the member who subscribed, so use a key that member created in that workspace');
  }
  if (!response.ok) throw new Error(`OpenCode Go usage returned HTTP ${response.status}`);
  const payload = (await response.json().catch(() => null)) as Json | null;
  const windows: Json = {};
  for (const [label, field] of [['5h', 'rolling'], ['weekly', 'weekly'], ['monthly', 'monthly']] as const) {
    const entry = payload?.usage?.[field];
    if (typeof entry?.percent !== 'number') continue;
    // A window at 0% reports now plus its length as resetsAt, a time nothing happens at.
    windows[label] = usageWindow({ usedPercent: clamp(entry.percent), resetAt: entry.percent > 0 ? timestamp(entry.resetsAt) : null });
  }
  if (!Object.keys(windows).length) throw new Error('OpenCode Go usage data could not be parsed');
  return windows;
}

function openCodeGo(deps: QuotaDeps): QuotaProvider {
  const id = 'opencode-go';
  const name = 'OpenCode Go';
  const readKey = async () => str((await deps.readCredentials())[id]?.key);
  return {
    id,
    name,
    isConfigured: async () => Boolean(deps.readManaged(id)) || Boolean(await readKey()),
    fetchQuota: async () => {
      const credential = deps.readManaged(id);
      let key: string | null = null;
      try {
        key = await readKey();
      } catch (error) {
        if (!credential) throw error;
      }
      if (!key && !credential) return quotaResult(id, name, { ok: false, configured: false, error: 'Not configured' });
      let failure: unknown;
      for (const attempt of [
        key ? () => openCodeGoKeyUsage(deps, key!) : null,
        credential ? () => fetchOpenCodeGoDashboard(deps, credential) : null,
      ]) {
        if (!attempt) continue;
        try {
          return quotaResult(id, name, { ok: true, configured: true, usage: { windows: await attempt() } });
        } catch (error) {
          failure = error;
        }
      }
      return quotaResult(id, name, { ok: false, configured: true, error: failure instanceof Error ? failure.message : 'Request failed' });
    },
  };
}

function ollama(deps: QuotaDeps): QuotaProvider {
  const id = 'ollama-cloud';
  const name = 'Ollama Cloud';
  return {
    id,
    name,
    isConfigured: async () => Boolean(deps.readManaged(id)),
    fetchQuota: async () => {
      const credential = deps.readManaged(id);
      if (!credential) return quotaResult(id, name, { ok: false, configured: false, error: 'Not configured' });
      return quotaResult(id, name, { ok: true, configured: true, usage: { windows: await fetchOllamaUsage(deps, credential) } });
    },
  };
}

const CURSOR_BASE = 'https://api2.cursor.sh';
const CURSOR_CLIENT_ID = 'KbZUR41cY7W6zRSdpSUJ7I7mLYBKOCmB';

async function cursorPost(deps: QuotaDeps, method: string, token: string) {
  return getJson(deps, `${CURSOR_BASE}/aiserver.v1.DashboardService/${method}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' },
    body: '{}',
  });
}

async function cursorAccessToken(deps: QuotaDeps, auth: Record<string, string>, persist = false): Promise<string | null> {
  if (!auth.accessToken && !auth.refreshToken) return null;
  let expiresAt = 0;
  try {
    expiresAt = JSON.parse(Buffer.from(auth.accessToken!.split('.')[1]!, 'base64url').toString('utf8')).exp * 1000 || 0;
  } catch {
    expiresAt = 0;
  }
  if (expiresAt - Date.now() > 5 * 60_000 || !auth.refreshToken) return auth.accessToken || null;
  const response = await deps.fetchImpl(`${CURSOR_BASE}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'refresh_token', client_id: CURSOR_CLIENT_ID, refresh_token: auth.refreshToken }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json().catch(() => null)) as Json | null;
  if (body?.shouldLogout === true) throw new Error('Session expired - please sign in to Cursor again');
  if (!response.ok) throw new Error(response.status === 401 ? 'Cursor session expired' : `API error: ${response.status}`);
  const token = str(body?.access_token);
  if (!token) throw new Error('Cursor refresh response did not include an access token');
  if (persist) deps.writeManaged('cursor', { accessToken: token, refreshToken: auth.refreshToken });
  return token;
}

export async function validateCursorCredential(deps: QuotaDeps, credential: Record<string, string>) {
  const token = await cursorAccessToken(deps, credential);
  if (!token) throw new Error('Cursor credentials are invalid');
  await cursorPost(deps, 'GetCurrentPeriodUsage', token);
}

export async function importCursorCredential(deps: QuotaDeps) {
  const stateDb = path.join(deps.home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  const read = async (key: 'cursorAuth/accessToken' | 'cursorAuth/refreshToken') => {
    try {
      const { stdout } = await execFileAsync('sqlite3', ['-json', stateDb, `SELECT value FROM ItemTable WHERE key = '${key}' LIMIT 1;`], { windowsHide: true });
      return str(JSON.parse(stdout || '[]')[0]?.value) ?? '';
    } catch {
      return '';
    }
  };
  const credential = { accessToken: await read('cursorAuth/accessToken'), refreshToken: await read('cursorAuth/refreshToken') };
  const token = await cursorAccessToken(deps, credential);
  if (!token) throw new Error('Cursor credentials are unavailable');
  deps.writeManaged('cursor', { ...credential, accessToken: token });
}

function cursor(deps: QuotaDeps): QuotaProvider {
  const id = 'cursor';
  const name = 'Cursor';
  const load = () => {
    const fromFile = (file?: string) => {
      try {
        return file ? fs.readFileSync(file, 'utf8').trim() : '';
      } catch {
        return '';
      }
    };
    const env = {
      accessToken: deps.env.CURSOR_TOKEN || deps.env.CURSOR_ACCESS_TOKEN || '',
      refreshToken: deps.env.CURSOR_REFRESH_TOKEN || '',
    };
    if (env.accessToken || env.refreshToken) return { auth: env, managed: false };
    const file = { accessToken: fromFile(deps.env.CURSOR_TOKEN_FILE), refreshToken: fromFile(deps.env.CURSOR_REFRESH_TOKEN_FILE) };
    if (file.accessToken || file.refreshToken) return { auth: file, managed: false };
    return { auth: deps.readManaged(id) ?? {}, managed: true };
  };
  return {
    id,
    name,
    isConfigured: async () => {
      const { auth } = load();
      return Boolean(auth.accessToken || auth.refreshToken);
    },
    fetchQuota: async () => {
      const { auth, managed } = load();
      const token = await cursorAccessToken(deps, auth, managed);
      if (!token) return quotaResult(id, name, { ok: false, configured: false, error: 'Not configured' });
      const [usage, plan, credits] = await Promise.all([
        cursorPost(deps, 'GetCurrentPeriodUsage', token),
        cursorPost(deps, 'GetPlanInfo', token).catch(() => null),
        cursorPost(deps, 'GetCreditGrantsBalance', token).catch(() => null),
      ]);
      if (usage.enabled === false || !usage.planUsage) throw new Error('No active Cursor subscription');
      const planUsage: Json = usage.planUsage;
      const resetAt = timestamp(usage.billingCycleEnd ?? plan?.planInfo?.billingCycleEnd);
      const windowSeconds = resetAt ? Math.max(0, Math.floor((resetAt - Date.now()) / 1000)) : null;
      const cents = (value: unknown) => (num(value) === null ? null : `$${money(num(value)! / 100)}`);
      const make = (usedPercent: number | null, valueLabel?: string | null) =>
        usageWindow({ usedPercent, windowSeconds, resetAt, valueLabel });
      const limit = num(planUsage.limit);
      const remaining = num(planUsage.remaining);
      const planPercent = limit && remaining !== null ? clamp(((limit - remaining) / limit) * 100) : null;
      const windows: Json = { billing_cycle: make(num(planUsage.totalPercentUsed) ?? planPercent, cents(planUsage.totalSpend)) };
      if (num(planUsage.autoPercentUsed) !== null) windows.auto = make(num(planUsage.autoPercentUsed));
      if (num(planUsage.apiPercentUsed) !== null) windows.api = make(num(planUsage.apiPercentUsed));
      if (cents(planUsage.limit)) windows.plan_limit = make(planPercent, `${cents(planUsage.remaining) ?? '$0.00'} remaining of ${cents(planUsage.limit)}`);
      const spend: Json = usage.spendLimitUsage ?? {};
      const onDemand = num(spend.individualLimit) ?? num(spend.pooledLimit);
      if (onDemand && onDemand > 0) {
        const left = num(spend.individualRemaining) ?? num(spend.pooledRemaining) ?? 0;
        windows.on_demand = make(clamp(((onDemand - left) / onDemand) * 100), `${cents(left)} remaining of ${cents(onDemand)}`);
      }
      const balance = num(credits?.balanceCents ?? credits?.totalBalanceCents ?? credits?.amountCents);
      if (balance !== null) windows.credits = usageWindow({ usedPercent: null, valueLabel: cents(balance) });
      const planName = str(plan?.planInfo?.planName);
      return quotaResult(id, planName ? `${name} ${planName}` : name, { ok: true, configured: true, usage: { windows, ...accountLabel(usage) } });
    },
  };
}

function google(deps: QuotaDeps): QuotaProvider {
  const id = 'google';
  const name = 'Google';
  const sources = async () => {
    const found: Array<{ source: 'gemini' | 'antigravity'; access: string | null; refresh: string | null; project: string | null; expires: number | null }> = [];
    const split = (raw: unknown) => (str(raw) ?? '').split('|').map((part) => str(part));
    const entry = (await deps.readCredentials()).google;
    if (entry) {
      const value: Json = entry.oauth ?? entry;
      const [refresh, project, managed] = split(value.refresh);
      const access = str(value.access) ?? str(value.token);
      if (access || refresh) found.push({ source: 'gemini', access, refresh: refresh ?? null, project: project ?? managed ?? null, expires: timestamp(value.expires) });
    }
    for (const dir of [path.join(deps.home, '.config', 'opencode'), path.join(deps.home, '.local', 'share', 'opencode')]) {
      const data = readJson(path.join(dir, 'antigravity-accounts.json'));
      const account = data?.accounts?.[data.activeIndex ?? 0] ?? data?.accounts?.[0];
      if (!account?.refreshToken) continue;
      const [refresh, project, managed] = split(account.refreshToken);
      found.push({ source: 'antigravity', access: null, refresh: refresh ?? null, project: str(account.projectId) ?? str(account.managedProjectId) ?? project ?? managed ?? null, expires: null });
      break;
    }
    return found;
  };
  // OAuth client values are host-provided; the gateway does not embed client secrets.
  const refreshAccess = async (source: string, refresh: string) => {
    const prefix = `YURI_GOOGLE_${source.toUpperCase()}_CLIENT`;
    const clientId = deps.env[`${prefix}_ID`];
    const clientSecret = deps.env[`${prefix}_SECRET`];
    if (!clientId || !clientSecret) return null;
    const response = await deps.fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refresh, grant_type: 'refresh_token' }),
      signal: AbortSignal.timeout(15_000),
    });
    return response.ok ? str(((await response.json()) as Json).access_token) : null;
  };
  return {
    id,
    name,
    isConfigured: async () => (await sources()).length > 0,
    fetchQuota: async () => {
      const list = await sources();
      if (!list.length) return quotaResult(id, name, { ok: false, configured: false, error: 'Not configured' });
      const models: Json = {};
      const errors: string[] = [];
      for (const source of list) {
        let token = source.access;
        if (!token || (source.expires !== null && source.expires <= Date.now())) {
          token = source.refresh ? await refreshAccess(source.source, source.refresh) : null;
        }
        if (!token) {
          errors.push(`${source.source}: Failed to refresh OAuth token`);
          continue;
        }
        const add = (model: string, remainingFraction: unknown, reset: unknown) => {
          const resetAt = timestamp(reset);
          const fiveHour = source.source === 'antigravity' && !(resetAt && resetAt - Date.now() > 10 * 3600_000);
          const remaining = num(remainingFraction);
          models[model.startsWith(`${source.source}/`) ? model : `${source.source}/${model}`] = {
            windows: {
              [fiveHour ? '5h' : 'daily']: usageWindow({
                usedPercent: remaining === null ? null : Math.max(0, 100 - Math.round(remaining * 100)),
                windowSeconds: fiveHour ? 5 * 3600 : 86400,
                resetAt,
              }),
            },
          };
        };
        const init = { method: 'POST', ...bearer(token), body: JSON.stringify({ project: source.project ?? 'rising-fact-p41fc' }) };
        const before = Object.keys(models).length;
        if (source.source === 'gemini') {
          const quota = await getJson(deps, 'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota', init).catch(() => null);
          for (const bucket of quota?.buckets ?? []) if (str(bucket?.modelId)) add(bucket.modelId, bucket.remainingFraction, bucket.resetTime);
        }
        const available = await getJson(deps, 'https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels', init).catch(() => null);
        for (const [model, data] of Object.entries<Json>(available?.models ?? {})) {
          add(model, data?.quotaInfo?.remainingFraction, data?.quotaInfo?.resetTime);
        }
        if (Object.keys(models).length === before) errors.push(`${source.source}: Failed to fetch models`);
      }
      if (!Object.keys(models).length) return quotaResult(id, name, { ok: false, configured: true, error: errors[0] ?? 'Failed to fetch models' });
      return quotaResult(id, name, { ok: true, configured: true, usage: { windows: {}, models } });
    },
  };
}

function xai(deps: QuotaDeps): QuotaProvider {
  const id = 'xai';
  const name = 'Grok';
  const authPath = () =>
    str(deps.env.YURI_GROK_AUTH_PATH) ?? str(deps.env.GROK_AUTH_PATH) ??
    path.join(str(deps.env.GROK_HOME) ?? path.join(deps.home, '.grok'), 'auth.json');
  const read = () =>
    Object.values<Json>(readJson(authPath()) ?? {})
      .flatMap((value) => {
        const key = str(value?.key) ?? str(value?.access_token);
        const userId = str(value?.user_id) ?? str(value?.userId) ?? str(value?.principal_id);
        return key && userId ? [{ key, userId, expires: timestamp(value.expires_at ?? value.expiresAt) }] : [];
      })
      .sort((a, b) => (b.expires ?? 0) - (a.expires ?? 0))[0] ?? null;
  const expired = (expires: number | null) => expires !== null && expires <= Date.now();
  const renew = async () => {
    try {
      await execFileAsync(str(deps.env.YURI_GROK_CLI_PATH) ?? 'grok', ['-p', 'Reply with OK.', '--max-turns', '1', '--disable-web-search', '--no-subagents', '--no-memory'], { cwd: os.homedir(), timeout: 120_000 });
    } catch {
      // CLI stderr is not surfaced because it can contain account details.
      throw new Error('Grok Build CLI renewal failed. Run `grok login`.');
    }
  };
  const parseCents = (value: any): number | null =>
    value && typeof value === 'object' ? (value.val != null ? num(value.val) : Object.keys(value).length ? null : 0) : num(value);
  return {
    id,
    name,
    isConfigured: async () => Boolean(read()),
    fetchQuota: async () => {
      let auth = read();
      if (!auth) return quotaResult(id, name, { ok: false, configured: false, error: 'Not configured — run `grok login` (Grok Build CLI)' });
      if (expired(auth.expires)) {
        await renew();
        auth = read();
        if (!auth || expired(auth.expires)) throw new Error('Grok access token is still expired. Run `grok login`.');
      }
      const origin = str(deps.env.YURI_GROK_CLI_PROXY_ORIGIN) ?? 'https://cli-chat-proxy.grok.com';
      const payload = await getJson(deps, `${origin}/v1/billing?format=credits`, {
        headers: {
          Authorization: `Bearer ${auth.key}`, 'x-xai-token-auth': 'xai-grok-cli', accept: 'application/json',
          'x-userid': auth.userId, 'x-grok-client-version': str(deps.env.YURI_GROK_CLIENT_VERSION) ?? '1.0.0',
        },
      });
      const config: Json = payload.config ?? payload;
      const period: Json = config.currentPeriod ?? config.current_period ?? {};
      const start = timestamp(period.start ?? config.billingPeriodStart);
      const end = timestamp(period.end ?? config.billingPeriodEnd);
      const seconds = start !== null && end !== null ? Math.max(0, Math.round((end - start) / 1000)) : null;
      const limit = parseCents(config.monthlyLimit ?? config.monthly_limit);
      const used = parseCents(config.used);
      let percent = num(config.creditUsagePercent ?? config.credit_usage_percent);
      // proto3 JSON omits a zero value for the weekly credits shape.
      if (percent === null && (config.isUnifiedBillingUser || /WEEKLY/i.test(String(period.type ?? '')))) percent = 0;
      const monthly = percent === null && limit && used !== null;
      if (monthly) percent = (Math.max(0, used!) / limit!) * 100;
      const windows: Json = {};
      if (percent !== null) {
        windows[seconds ? windowLabel(seconds) : monthly ? 'monthly' : 'weekly'] = usageWindow({ usedPercent: clamp(percent), windowSeconds: seconds, resetAt: end });
      }
      const prepaid = parseCents(config.prepaidBalance ?? config.prepaid_balance);
      if (prepaid !== null && (prepaid > 0 || !Object.keys(windows).length)) {
        windows.credits_balance = usageWindow({ usedPercent: null, valueLabel: `$${money(Math.max(0, prepaid) / 100)} prepaid` });
      }
      if (!Object.keys(windows).length) throw new Error('No quota data in response');
      return quotaResult(id, name, { ok: true, configured: true, usage: { windows } });
    },
  };
}

export function createQuotaRegistry(deps: QuotaDeps): QuotaProvider[] {
  return [
    claude(deps),
    codex(deps),
    cursor(deps),
    google(deps),
    glm(deps, 'zai-coding-plan', 'z.ai', ['zai-coding-plan', 'zai', 'z.ai'], 'https://api.z.ai/api/monitor/usage/quota/limit', false),
    glm(deps, 'zhipuai-coding-plan', 'Zhipu AI Coding Plan', ['zhipuai-coding-plan', 'zhipuai', 'zhipu'], 'https://open.bigmodel.cn/api/monitor/usage/quota/limit', true),
    kimi(deps),
    openRouter(deps),
    nanoGpt(deps),
    copilot(deps, 'github-copilot', 'GitHub Copilot', false),
    copilot(deps, 'github-copilot-addon', 'GitHub Copilot Add-on', true),
    minimax(deps, 'minimax-coding-plan', 'MiniMax Coding Plan (minimax.io)', 'https://api.minimax.io/v1/token_plan/remains', 'https://api.minimax.io/v1/api/openplatform/coding_plan/remains'),
    minimax(deps, 'minimax-cn-coding-plan', 'MiniMax Coding Plan (minimaxi.com)', 'https://api.minimaxi.com/v1/token_plan/remains', 'https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains'),
    ollama(deps),
    wafer(deps),
    openCodeGo(deps),
    xai(deps),
  ];
}
