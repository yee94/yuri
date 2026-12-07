import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ProviderCredentials } from './quota-providers.ts';

type Json = Record<string, any>;

export interface MagpieDeps {
  readonly fetchImpl: typeof fetch;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly readCredentials: () => Promise<ProviderCredentials>;
  readonly readProviderConfigs: (directory?: string) => Promise<Record<string, Json>>;
}

interface Source {
  readonly id: string;
  readonly name: string;
  readonly baseURL: string;
  readonly headers: Record<string, string>;
  readonly explicit: boolean;
}

const record = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const hash = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 20);
const time = (v: unknown) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);
const finite = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export class MagpieError extends Error {
  constructor(
    message: string,
    readonly status = 502,
    readonly code = 'MAGPIE_REFRESH_FAILED',
    readonly clearPrevious = false,
  ) {
    super(message);
  }
}

const KNOWN_MESSAGE = /^(Magpie |Invalid Magpie |The endpoint|This Magpie )/;

export function magpieBaseURL(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid Magpie URL');
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  url.pathname = pathname.endsWith('/v1') ? pathname : `${pathname}/v1`;
  return url.href.replace(/\/$/, '');
}

/** Read only Magpie's own address hints. A hint is never proof of a running gateway. */
async function discoverLocal(deps: MagpieDeps) {
  const urls = new Set<string>();
  let incomplete = false;
  if (deps.env.MAGPIE_ADDR) {
    try {
      const url = new URL(`http://${deps.env.MAGPIE_ADDR}`);
      if (['0.0.0.0', '[::]'].includes(url.hostname)) url.hostname = '127.0.0.1';
      urls.add(url.href);
    } catch {
      incomplete = true;
    }
  }
  const directories = new Set([path.join(deps.home, '.config', 'magpie')]);
  const xdg = deps.env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) directories.add(path.join(xdg, 'magpie'));
  for (const directory of directories) {
    try {
      if (!(await fs.stat(directory)).isDirectory()) continue;
      let settings: Json = {};
      try {
        settings = JSON.parse(await fs.readFile(path.join(directory, 'settings.json'), 'utf8'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const port = Number.isInteger(settings?.port) && settings.port >= 1024 && settings.port <= 65535 ? settings.port : 3425;
      urls.add(`http://127.0.0.1:${port}`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') incomplete = true;
    }
  }
  return { urls: [...urls], incomplete };
}

async function discover(deps: MagpieDeps, directory: string | undefined, manualURL: string) {
  const [connections, local] = await Promise.all([
    Promise.all([deps.readProviderConfigs(directory), deps.readCredentials()]).catch(() => null),
    discoverLocal(deps),
  ]);
  const [providers, credentials] = connections ?? [{}, {} as ProviderCredentials];
  const candidates: Source[] = [];
  for (const [id, provider] of Object.entries<Json>(providers)) {
    let baseURL: string;
    try {
      baseURL = magpieBaseURL(text(provider.settings?.baseURL));
    } catch {
      continue;
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    for (const [name, value] of Object.entries(provider.headers ?? {})) {
      if (typeof value === 'string' && ['authorization', 'x-api-key'].includes(name.toLowerCase())) headers[name] = value;
    }
    const key = credentials[id]?.type === 'api' ? credentials[id]!.key : text(provider.settings?.apiKey);
    if (key && !Object.keys(headers).some((n) => n.toLowerCase() === 'authorization')) headers.Authorization = `Bearer ${key}`;
    candidates.push({ id: hash(`${baseURL}\n${id}`), name: text(provider.name) || id, baseURL, headers, explicit: /magpie/i.test(id) || /magpie/i.test(text(provider.name)) });
  }
  if (manualURL) {
    const baseURL = magpieBaseURL(manualURL);
    const key = deps.env.YURI_MAGPIE_API_KEY;
    candidates.push({
      id: hash(`${baseURL}\nmanual`), name: 'Magpie', baseURL, explicit: true,
      headers: { Accept: 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    });
  }
  for (const url of local.urls) {
    const baseURL = magpieBaseURL(url);
    if (candidates.some((c) => c.baseURL === baseURL)) continue;
    candidates.push({ id: hash(`${baseURL}\nlocal`), name: 'Magpie', baseURL, headers: { Accept: 'application/json' }, explicit: false });
  }
  const seen = new Set<string>();
  const unique = candidates.filter((s) => {
    const key = JSON.stringify([s.baseURL, Object.entries(s.headers).sort()]);
    return !seen.has(key) && Boolean(seen.add(key));
  });
  return { unique, incomplete: !connections || local.incomplete };
}

async function requestJSON(deps: MagpieDeps, url: string, headers: Record<string, string>, timeout: number, method = 'GET') {
  const response = await deps.fetchImpl(url, { method, headers, redirect: 'error', signal: AbortSignal.timeout(timeout) });
  if (!response.ok) {
    const denied = response.status === 401 || response.status === 403;
    throw Object.assign(
      new Error(denied ? 'Magpie quota access denied (check gateway key permissions)' : `Magpie request failed (HTTP ${response.status})`),
      { httpStatus: response.status },
    );
  }
  return (await response.json()) as Json;
}

const emptyWindow = {
  usedPercent: null, remainingPercent: null, windowSeconds: null,
  resetAfterSeconds: null, resetAt: null, resetAtFormatted: null, resetAfterFormatted: null,
};

export function projectMagpieQuotas(payload: Json, source: Pick<Source, 'id' | 'name'>, now = Date.now()) {
  if (!record(payload) || payload.object !== 'list' || !Array.isArray(payload.data)) throw new Error('Invalid Magpie quota response');
  const providers = new Map<string, Json>();
  for (const q of payload.data) {
    if (!record(q) || !text(q.provider) || !Array.isArray(q.windows)) throw new Error('Invalid Magpie quota response');
    const id = `magpie:${source.id}:${encodeURIComponent(q.provider)}`;
    let result = providers.get(id);
    if (!result) {
      result = {
        providerId: id,
        providerName: `${text(q.name) || q.provider} · Magpie${source.name.toLowerCase() === 'magpie' ? '' : ` (${source.name})`}`,
        sourceId: source.id, source: 'magpie', upstreamProviderId: q.provider,
        ok: true, configured: true, fetchedAt: now, usage: { windows: {}, accounts: [] },
      };
      providers.set(id, result);
    }
    const deferred = (v: unknown) => /^not read yet:/i.test(text(v).trim());
    const manualRefresh = q.readWhenAsked === true || q.readDeferred === true || deferred(q.error) || deferred(q.readError);
    const account: Json = {
      id: hash(JSON.stringify([q.kind, q.user, q.from, q.seat])),
      name: text(q.alias) || text(q.user) || text(q.plan) || text(q.name) || q.provider,
      user: text(q.user), plan: text(q.plan), kind: text(q.kind), from: text(q.from), balance: text(q.balance),
      error: q.error ? 'Magpie could not read this account’s quota' : undefined,
      readAt: time(q.readAt) ?? time(q.asOf), stale: Boolean(q.asOf || q.readDeferred),
      ...(manualRefresh ? { manualRefresh: true } : {}), windows: {},
    };
    q.windows.forEach((w: unknown, i: number) => {
      if (!record(w) || typeof w.name !== 'string') throw new Error('Invalid Magpie quota window');
      const resetAt = time(w.resetsAt);
      // Magpie's own rule: a text row or a wallet balance has no share to fill.
      const noShare = Boolean(w.text) || finite(w.balance) !== null;
      const hasShare = !w.unlimited && !noShare;
      const unit = text(w.unit) ? ` ${w.unit}` : '';
      const window = {
        ...emptyWindow,
        usedPercent: hasShare ? finite(w.used) : null,
        remainingPercent: hasShare ? finite(w.remaining) : null,
        resetAt,
        resetAfterSeconds: resetAt === null ? null : Math.max(0, Math.ceil((resetAt - now) / 1000)),
        valueLabel: w.unlimited
          ? '∞'
          : text(w.display) ||
            (finite(w.amount) !== null && (finite(w.limit) ?? 0) > 0 ? `${w.amount} / ${w.limit}${unit}`
              : noShare && finite(w.balance) !== null ? `${w.balance}${unit}` : null),
        label: w.name,
        disablePace: true,
        ...(text(w.pool) ? { pool: w.pool } : {}),
      };
      account.windows[`${i}:${w.name}`] = window;
      // Informational window serialized as used: 0; kept in details only.
      if (q.provider === 'zcode' && w.name === "ZCode gift plans (-Trial models) need ZCode's sign-in") return;
      const label = `${account.name} · ${w.name}`;
      const windows = result!.usage.windows;
      windows[Object.hasOwn(windows, label) ? `${label} (${result!.usage.accounts.length + 1}.${i + 1})` : label] = window;
    });
    if (account.balance) {
      const window = { ...emptyWindow, valueLabel: account.balance, label: 'credits_balance', disablePace: true };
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

const identify = async (deps: MagpieDeps, source: Source) => {
  const info = await requestJSON(deps, source.baseURL, source.headers, 2500);
  return info?.name === 'magpie' && Array.isArray(info.apis) && info.apis.includes('/v1/magpie/quotas');
};

export async function fetchMagpieQuotas(deps: MagpieDeps, options: { directory?: string; manualURL?: string; refresh?: boolean }) {
  const { unique, incomplete } = await discover(deps, options.directory, options.manualURL ?? '');
  const sources: Json[] = new Array(unique.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, unique.length) }, async () => {
      while (cursor < unique.length) {
        const index = cursor++;
        const source = unique[index]!;
        const base = { id: source.id, name: source.name };
        let identified = false;
        try {
          identified = await identify(deps, source);
          if (!identified) {
            if (source.explicit) throw new Error('The endpoint did not identify itself as Magpie with quota support');
            sources[index] = { ...base, results: [], ignored: true };
            continue;
          }
          let payload: Json;
          let refreshError: string | undefined;
          const kept = `${source.baseURL}/magpie/quotas?kept=1`;
          try {
            payload = await requestJSON(deps, options.refresh ? `${source.baseURL}/magpie/quotas` : kept, source.headers, options.refresh ? 15_000 : 5000);
          } catch (error) {
            if (!options.refresh || /access denied/.test((error as Error).message)) throw error;
            payload = await requestJSON(deps, kept, source.headers, 5000);
            refreshError = 'Magpie refresh failed; showing its last reading';
          }
          const results = projectMagpieQuotas(payload, source);
          if (refreshError) {
            for (const result of results) {
              result.ok = false;
              result.error = refreshError;
              for (const account of result.usage.accounts) account.stale = true;
            }
          }
          sources[index] = { ...base, results, identified: true, ...(refreshError ? { error: refreshError } : {}) };
        } catch (error) {
          // Upstream bodies, URLs, account errors and credentials are never forwarded.
          const message = (error as Error).message;
          const known = KNOWN_MESSAGE.test(message);
          sources[index] = {
            ...base,
            results: [],
            error: known ? message : identified || source.explicit ? 'Magpie is unavailable' : 'Provider identity could not be checked',
            clearPrevious: known && /access denied/.test(message),
            identified: identified || source.explicit,
          };
        }
      }
    }),
  );
  return { sources, incomplete };
}

export async function refreshMagpieQuota(
  deps: MagpieDeps,
  input: { directory?: string; manualURL?: string; sourceId: string; provider: string; user: string },
) {
  if (!input.sourceId || !input.provider) {
    throw new MagpieError('Magpie sourceId and provider are required', 400, 'INVALID_MAGPIE_REFRESH');
  }
  const { unique } = await discover(deps, input.directory, input.manualURL ?? '');
  const source = unique.find((c) => c.id === input.sourceId);
  if (!source) throw new MagpieError('Magpie quota source not found', 404, 'SOURCE_NOT_FOUND');
  try {
    if (!(await identify(deps, source))) {
      throw new MagpieError('The endpoint did not identify itself as Magpie with quota support', 502, 'INVALID_MAGPIE_SOURCE');
    }
    const params = new URLSearchParams({ provider: input.provider });
    if (input.user) params.set('user', input.user);
    try {
      await requestJSON(deps, `${source.baseURL}/magpie/quotas/refresh?${params}`, source.headers, 35_000, 'POST');
    } catch (error) {
      const status = (error as { httpStatus?: number }).httpStatus;
      if (status === 401 || status === 403) {
        throw new MagpieError('Magpie quota access denied (check gateway key permissions)', status, 'ACCESS_DENIED', true);
      }
      if (status === 404 || status === 405) {
        throw new MagpieError('This Magpie gateway does not support single-item quota refresh', 501, 'UNSUPPORTED_REFRESH');
      }
      if (status === 400) throw new MagpieError('Magpie could not refresh this quota item', 400, 'INVALID_MAGPIE_REFRESH');
      throw error;
    }
    const payload = await requestJSON(deps, `${source.baseURL}/magpie/quotas?kept=1`, source.headers, 5000);
    if (!Array.isArray(payload?.data)) throw new Error('Invalid Magpie quota response');
    const user = input.user.toLowerCase();
    const matched = payload.data.filter(
      (item: unknown) => record(item) && text(item.provider) === input.provider && (!user || text(item.user).toLowerCase() === user),
    );
    const [result] = projectMagpieQuotas({ object: 'list', data: matched }, source);
    return { sourceId: source.id, provider: input.provider, user: input.user, result: result ?? null };
  } catch (error) {
    if (error instanceof MagpieError) throw error;
    const message = (error as Error).message;
    throw new MagpieError(KNOWN_MESSAGE.test(message) ? message : 'Magpie is unavailable');
  }
}
