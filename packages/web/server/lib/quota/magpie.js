import { createHash } from 'node:crypto';
import { readOpenCodeCredentials, readOpenCodeProviderConfigs } from '../opencode/auth.js';
import { discoverLocalMagpie } from './magpie-local.js';

const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v) => typeof v === 'string' ? v : '';
const isDeferredQuotaNotice = (v) => typeof v === 'string' && /^not read yet:/i.test(v.trim());
const hash = (v) => createHash('sha256').update(v).digest('hex').slice(0, 20);
const time = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null;
const percent = (v) => typeof v === 'number' && Number.isFinite(v) ? v : null;

export function magpieBaseURL(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid Magpie URL');
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  url.pathname = pathname.endsWith('/v1') ? pathname : `${pathname}/v1`;
  return url.href.replace(/\/$/, '');
}

const emptyWindow = () => ({ usedPercent: null, remainingPercent: null, windowSeconds: null,
  resetAfterSeconds: null, resetAt: null, resetAtFormatted: null, resetAfterFormatted: null });

export function projectMagpieQuotas(payload, source, now = Date.now()) {
  if (!record(payload) || payload.object !== 'list' || !Array.isArray(payload.data)) throw new Error('Invalid Magpie quota response');
  const providers = new Map();
  for (const q of payload.data) {
    if (!record(q) || !text(q.provider) || !Array.isArray(q.windows)) throw new Error('Invalid Magpie quota response');
    const id = `magpie:${source.id}:${encodeURIComponent(q.provider)}`;
    let result = providers.get(id);
    if (!result) {
      result = { providerId: id, providerName: `${text(q.name) || q.provider} · Magpie${source.name.toLowerCase() === 'magpie' ? '' : ` (${source.name})`}`,
        sourceId: source.id, source: 'magpie', upstreamProviderId: q.provider,
        ok: true, configured: true, fetchedAt: now, usage: { windows: {}, accounts: [] } };
      providers.set(id, result);
    }
    const manualRefresh = Boolean(
      q.readWhenAsked === true
      || q.readDeferred === true
      || isDeferredQuotaNotice(q.error)
      || isDeferredQuotaNotice(q.readError),
    );
    const account = { id: hash(JSON.stringify([q.kind, q.user, q.from, q.seat])),
      name: text(q.alias) || text(q.user) || text(q.plan) || text(q.name) || q.provider,
      user: text(q.user), plan: text(q.plan), kind: text(q.kind), from: text(q.from),
      balance: text(q.balance), error: q.error ? 'Magpie could not read this account’s quota' : undefined,
      readAt: time(q.readAt) ?? time(q.asOf), stale: Boolean(q.asOf || q.readDeferred),
      ...(manualRefresh ? { manualRefresh: true } : {}), windows: {} };
    for (const [i, w] of q.windows.entries()) {
      if (!record(w) || typeof w.name !== 'string') throw new Error('Invalid Magpie quota window');
      const resetAt = time(w.resetsAt);
      // Magpie's own rule (quotaNoShare): a text row or a wallet balance has no share to fill
      const noShare = Boolean(w.text) || (typeof w.balance === 'number' && Number.isFinite(w.balance));
      const hasShare = !w.unlimited && !noShare;
      const window = { ...emptyWindow(),
        usedPercent: hasShare ? percent(w.used) : null, remainingPercent: hasShare ? percent(w.remaining) : null,
        resetAt, resetAfterSeconds: resetAt === null ? null : Math.max(0, Math.ceil((resetAt - now) / 1000)),
        valueLabel: w.unlimited ? '∞' : text(w.display) || (Number.isFinite(w.amount) && Number.isFinite(w.limit) && w.limit > 0 ? `${w.amount} / ${w.limit}${text(w.unit) ? ` ${w.unit}` : ''}` : noShare && Number.isFinite(w.balance) ? `${w.balance}${text(w.unit) ? ` ${w.unit}` : ''}` : null),
        label: w.name, disablePace: true,
        ...(text(w.pool) ? { pool: w.pool } : {}),
      };
      account.windows[`${i}:${w.name}`] = window;
      // Magpie serializes this informational window as used: 0 without its
      // internal Aside flag. Keep it in details, not the compact quota projection.
      if (q.provider === 'zcode' && w.name === "ZCode gift plans (-Trial models) need ZCode's sign-in") continue;
      const label = `${account.name} · ${w.name}`;
      const key = Object.hasOwn(result.usage.windows, label) ? `${label} (${result.usage.accounts.length + 1}.${i + 1})` : label;
      result.usage.windows[key] = window;
    }
    if (account.balance) {
      const window = { ...emptyWindow(), valueLabel: account.balance, label: 'credits_balance', disablePace: true };
      account.windows.balance = window;
      result.usage.windows[`${account.name} · ${q.kind} (${result.usage.accounts.length + 1})`] = window;
    }
    if (account.error) {
      result.ok = false;
      result.error = 'Some Magpie accounts could not be refreshed';
    }
    result.usage.accounts.push(account);
  }
  return [...providers.values()];
}

async function requestJSON(fetchImpl, url, { method = 'GET', headers, timeout, signal } = {}) {
  const response = await fetchImpl(url, { method, headers, redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout) });
  if (!response.ok) {
    const error = new Error(response.status === 401 || response.status === 403
      ? 'Magpie quota access denied (check gateway key permissions)' : `Magpie request failed (HTTP ${response.status})`);
    error.httpStatus = response.status;
    throw error;
  }
  return response.json();
}

async function getJSON(fetchImpl, url, headers, timeout, signal) {
  return requestJSON(fetchImpl, url, { method: 'GET', headers, timeout, signal });
}

function magpieRefreshError(message, { status = 502, code = 'MAGPIE_REFRESH_FAILED', clearPrevious = false } = {}) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (clearPrevious) error.clearPrevious = true;
  return error;
}

async function discoverMagpieCandidates({ directory, manualURL = '', loadProviders = readOpenCodeProviderConfigs,
  loadCredentials = readOpenCodeCredentials, discoverLocal = discoverLocalMagpie } = {}) {
  const [connections, local] = await Promise.all([
    Promise.all([loadProviders(directory), loadCredentials()]).catch(() => null),
    discoverLocal().catch(() => ({ urls: [], incomplete: true })),
  ]);
  const [providers, credentials] = connections ?? [{}, {}];
  const candidates = [];
  for (const [id, p] of Object.entries(providers)) {
    const raw = p.settings?.baseURL;
    if (!text(raw)) continue;
    let baseURL;
    try { baseURL = magpieBaseURL(raw); } catch { continue; }
    const headers = { Accept: 'application/json' };
    for (const [name, value] of Object.entries(p.headers || {})) {
      if (typeof value === 'string' && ['authorization', 'x-api-key'].includes(name.toLowerCase())) headers[name] = value;
    }
    const key = credentials[id]?.type === 'api' ? credentials[id].key : text(p.settings?.apiKey);
    if (key && !Object.keys(headers).some((name) => name.toLowerCase() === 'authorization')) headers.Authorization = `Bearer ${key}`;
    candidates.push({ id: hash(`${baseURL}\n${id}`), name: text(p.name) || id, baseURL, headers, explicit: /magpie/i.test(id) || /magpie/i.test(text(p.name)) });
  }
  if (manualURL) {
    const baseURL = magpieBaseURL(manualURL);
    candidates.push({ id: hash(`${baseURL}\nmanual`), name: 'Magpie', baseURL, explicit: true,
      headers: { Accept: 'application/json', ...(process.env.YURI_MAGPIE_API_KEY ? { Authorization: `Bearer ${process.env.YURI_MAGPIE_API_KEY}` } : {}) } });
  }
  for (const url of local.urls) {
    let baseURL;
    try { baseURL = magpieBaseURL(url); } catch { continue; }
    if (candidates.some((candidate) => candidate.baseURL === baseURL)) continue;
    candidates.push({ id: hash(`${baseURL}\nlocal`), name: 'Magpie', baseURL,
      headers: { Accept: 'application/json' }, explicit: false, local: true });
  }
  const seen = new Set();
  const unique = candidates.filter((s) => {
    const key = JSON.stringify([s.baseURL, Object.entries(s.headers).sort()]);
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
  return { unique, incomplete: !connections || local.incomplete };
}

/** One aggregate request per distinct URL/credential scope, at most four in flight. No persistent credential cache. */
export async function fetchMagpieQuotas({ directory, manualURL = '', refresh = false, signal,
  loadProviders = readOpenCodeProviderConfigs, loadCredentials = readOpenCodeCredentials,
  discoverLocal = discoverLocalMagpie, fetchImpl = fetch } = {}) {
  const { unique, incomplete } = await discoverMagpieCandidates({ directory, manualURL, loadProviders, loadCredentials, discoverLocal });
  const sources = new Array(unique.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(4, unique.length) }, async () => {
    while (cursor < unique.length) {
      const index = cursor++;
      const source = unique[index];
      let identified = false;
      try {
        const info = await getJSON(fetchImpl, source.baseURL, source.headers, 2500, signal);
        identified = info?.name === 'magpie' && Array.isArray(info.apis) && info.apis.includes('/v1/magpie/quotas');
        if (!identified) {
          if (source.explicit) throw new Error('The endpoint did not identify itself as Magpie with quota support');
          sources[index] = { id: source.id, name: source.name, results: [], ignored: true }; continue;
        }
        let payload;
        let refreshError;
        try {
          payload = await getJSON(fetchImpl, `${source.baseURL}/magpie/quotas${refresh ? '' : '?kept=1'}`, source.headers, refresh ? 15000 : 5000, signal);
        } catch (error) {
          if (!refresh || signal?.aborted || /access denied/.test(error.message)) throw error;
          payload = await getJSON(fetchImpl, `${source.baseURL}/magpie/quotas?kept=1`, source.headers, 5000, signal);
          refreshError = 'Magpie refresh failed; showing its last reading';
        }
        const results = projectMagpieQuotas(payload, source);
        if (refreshError) for (const result of results) {
          result.ok = false; result.error = refreshError;
          for (const account of result.usage.accounts) account.stale = true;
        }
        sources[index] = { id: source.id, name: source.name, results, identified: true, ...(refreshError ? { error: refreshError } : {}) };
      } catch (error) {
        // Do not forward upstream response bodies, URLs, account errors or credentials.
        const known = error instanceof Error && /^(Magpie |Invalid Magpie |The endpoint)/.test(error.message);
        sources[index] = { id: source.id, name: source.name, results: [],
          error: known ? error.message : identified || source.explicit ? 'Magpie is unavailable' : 'Provider identity could not be checked',
          clearPrevious: known && /access denied/.test(error.message),
          identified: identified || source.explicit };
      }
    }
  }));
  return { sources, incomplete };
}

/**
 * Refreshes one Magpie provider card (or one account when `user` is non-empty) on the exact
 * discovered source, then reads only the cached quota report (`?kept=1`) and returns the matched
 * provider slice without refreshing any other source, provider, or account.
 */
export async function refreshMagpieQuota({ directory, manualURL = '', sourceId = '', provider = '', user = '', signal,
  loadProviders = readOpenCodeProviderConfigs, loadCredentials = readOpenCodeCredentials,
  discoverLocal = discoverLocalMagpie, fetchImpl = fetch } = {}) {
  const targetSourceId = text(sourceId).trim();
  const targetProvider = text(provider).trim();
  const targetUser = text(user);
  if (!targetSourceId || !targetProvider) {
    throw magpieRefreshError('Invalid Magpie refresh target', { status: 400, code: 'INVALID_MAGPIE_REFRESH' });
  }
  const { unique } = await discoverMagpieCandidates({ directory, manualURL, loadProviders, loadCredentials, discoverLocal });
  const source = unique.find((candidate) => candidate.id === targetSourceId);
  if (!source) {
    throw magpieRefreshError('Magpie quota source not found', { status: 404, code: 'SOURCE_NOT_FOUND' });
  }
  let identified = false;
  try {
    const info = await getJSON(fetchImpl, source.baseURL, source.headers, 2500, signal);
    identified = info?.name === 'magpie' && Array.isArray(info.apis) && info.apis.includes('/v1/magpie/quotas');
    if (!identified) {
      throw magpieRefreshError('The endpoint did not identify itself as Magpie with quota support', { status: 502, code: 'INVALID_MAGPIE_SOURCE' });
    }
    const params = new URLSearchParams({ provider: targetProvider });
    if (targetUser) params.set('user', targetUser);
    try {
      await requestJSON(fetchImpl, `${source.baseURL}/magpie/quotas/refresh?${params.toString()}`, {
        method: 'POST', headers: source.headers, timeout: 35000, signal,
      });
    } catch (error) {
      if (error?.httpStatus === 401 || error?.httpStatus === 403) {
        throw magpieRefreshError('Magpie quota access denied (check gateway key permissions)', {
          status: error.httpStatus, code: 'ACCESS_DENIED', clearPrevious: true,
        });
      }
      if (error?.httpStatus === 404 || error?.httpStatus === 405) {
        throw magpieRefreshError('This Magpie gateway does not support single-item quota refresh', {
          status: 501, code: 'UNSUPPORTED_REFRESH',
        });
      }
      if (error?.httpStatus === 400) {
        throw magpieRefreshError('Magpie could not refresh this quota item', {
          status: 400, code: 'INVALID_MAGPIE_REFRESH',
        });
      }
      throw error;
    }
    const payload = await getJSON(fetchImpl, `${source.baseURL}/magpie/quotas?kept=1`, source.headers, 5000, signal);
    if (!record(payload) || payload.object !== 'list' || !Array.isArray(payload.data)) {
      throw new Error('Invalid Magpie quota response');
    }
    const targetUserLower = targetUser.toLowerCase();
    const matched = payload.data.filter((item) => record(item) && text(item.provider) === targetProvider
      && (!targetUser || text(item.user).toLowerCase() === targetUserLower));
    const projected = projectMagpieQuotas({ object: 'list', data: matched }, source);
    return { sourceId: source.id, provider: targetProvider, user: targetUser, result: projected[0] ?? null };
  } catch (error) {
    if (typeof error?.status === 'number') throw error;
    const known = error instanceof Error && /^(Magpie |Invalid Magpie |The endpoint|This Magpie )/.test(error.message);
    throw magpieRefreshError(
      known ? error.message : identified || source.explicit ? 'Magpie is unavailable' : 'Provider identity could not be checked',
      { status: error?.httpStatus === 401 || error?.httpStatus === 403 ? error.httpStatus : 502,
        clearPrevious: known && /access denied/.test(error.message) },
    );
  }
}
