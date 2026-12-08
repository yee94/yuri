import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { GatewayConfigData } from '../../core/config.ts';
import type { GatewayRouter } from '../../core/router.ts';
import { readJsonObject, writeFileAtomic, type SettingsStore } from '../config/settings-store.ts';
import { discoverCustomModels } from '../config/service.ts';
import { body, fail, isRecord, json, route, text, type Body } from '../workspace/http.ts';
import { createConfigSyncReceiver, type ConfigSyncTransfer } from './config-sync.ts';
import { createHostUpdateService } from './host-update.ts';
import { createQuotaService, type QuotaServiceDeps } from './quota.ts';
import { createUsageAnalyticsStore, resolveOpenCodeDbSources, type UsageAnalyticsStore } from './usage-analytics.ts';
import { createVoiceService } from './voice.ts';

const PROMPT_ID = /^[a-z0-9._-]{1,160}$/;
const MAX_PROMPT_LENGTH = 200_000;

export function createMagicPromptStore(dataDir: string) {
  const file = path.join(dataDir, 'magic-prompts.json');
  let queue: Promise<unknown> = Promise.resolve();

  const read = async () => {
    const parsed = await readJsonObject(file);
    const overrides = isRecord(parsed.overrides) ? parsed.overrides : {};
    return {
      version: 1,
      overrides: Object.fromEntries(
        Object.entries(overrides).filter((entry): entry is [string, string] => PROMPT_ID.test(entry[0]) && typeof entry[1] === 'string'),
      ),
    };
  };

  // A corrupt file rejects the write, so existing overrides are never replaced by an empty merge.
  const mutate = (change: (overrides: Record<string, string>) => Record<string, string>) => {
    const next = queue.then(async () => {
      const state = { version: 1, overrides: change((await read()).overrides) };
      await writeFileAtomic(file, JSON.stringify(state, null, 2));
      return state;
    });
    queue = next.catch(() => {});
    return next;
  };

  const checkId = (id: string) => {
    if (!PROMPT_ID.test(id)) throw fail(400, 'validation_error', 'Invalid prompt id');
    return id;
  };

  return {
    read,
    set: (id: string, value: string) => {
      checkId(id);
      if (id.endsWith('.visible') && !value.trim()) throw fail(400, 'validation_error', 'Visible prompt text cannot be empty');
      if (value.length > MAX_PROMPT_LENGTH) throw fail(400, 'validation_error', 'Prompt text is too long');
      return mutate((overrides) => ({ ...overrides, [id]: value }));
    },
    reset: (id: string) => {
      checkId(id);
      return mutate(({ [id]: _removed, ...rest }) => rest);
    },
    resetAll: () => mutate(() => ({})),
  };
}

const TOOLS = {
  'ego-lite': { command: 'ego-browser', bundles: ['ego lite', 'Ego Lite', 'ego-lite'] },
  cue: { command: 'cue', bundles: ['Cue'] },
};

/** Filesystem probing only: never spawns or executes anything. */
export async function detectDesktopTools(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) {
  const windows = platform === 'win32';
  const dirs = [
    ...(env.PATH ?? env.Path ?? '').split(windows ? ';' : ':').filter(Boolean),
    path.join(home, '.local', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.npm-global', 'bin'),
  ];
  const entries = await Promise.all(
    Object.entries(TOOLS).map(async ([id, tool]) => {
      const candidates = dirs.flatMap((dir) =>
        (windows ? ['', '.exe', '.cmd', '.bat'] : ['']).map((ext) => path.join(dir, `${tool.command}${ext}`)),
      );
      if (platform === 'darwin') {
        for (const root of ['/Applications', path.join(home, 'Applications')]) {
          for (const name of tool.bundles) candidates.push(path.join(root, `${name}.app`, 'Contents', 'MacOS', name));
        }
      }
      let unknown = false;
      for (const candidate of candidates) {
        try {
          if (!(await fs.stat(candidate)).isFile()) continue;
          await fs.access(candidate, windows ? constants.F_OK : constants.X_OK);
          return [id, 'installed'] as const;
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) unknown = true;
        }
      }
      return [id, unknown ? 'unknown' : 'missing'] as const;
    }),
  );
  return Object.fromEntries(entries);
}

/** Inference over the connected agent runtime, owned by the runtime stream. */
export interface LlmDelegate {
  readonly catalog: () => Promise<{ connected: string[]; providers: unknown[]; models: unknown[] }>;
  readonly complete: (input: Body, signal: AbortSignal) => Promise<Body>;
}

export interface BrowserProviderHost {
  readonly catalog: () => Promise<unknown>;
  readonly select: (id: string) => Promise<string>;
  readonly dispatch: (input: Body, signal: AbortSignal) => Promise<{ providerId: string; data: unknown }>;
}

export interface OpsServiceDeps {
  readonly config: GatewayConfigData;
  readonly settings: SettingsStore;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly llm?: LlmDelegate;
  readonly browserProviders?: BrowserProviderHost;
  readonly readCredentials?: QuotaServiceDeps['readCredentials'];
  readonly readProviderConfigs?: QuotaServiceDeps['readProviderConfigs'];
  readonly configSyncCredentials?: ConfigSyncTransfer;
  readonly configSyncMagpie?: ConfigSyncTransfer;
  readonly usageSources?: () => string[];
  readonly currentVersion?: string;
  readonly serverId?: () => Promise<string> | string;
  readonly checkForUpdates?: (query: Record<string, string>) => Promise<unknown>;
}

const messageContent = (completion: Body) =>
  String(((completion.choices as Array<{ message?: { content?: unknown } }> | undefined)?.[0]?.message?.content) ?? '').trim();

export function createOpsService(deps: OpsServiceDeps) {
  const { config, settings } = deps;
  const home = deps.home ?? os.homedir();
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const quota = createQuotaService({
    dataDir: config.dataDir, home, env, fetchImpl, settings,
    readCredentials: deps.readCredentials, readProviderConfigs: deps.readProviderConfigs,
  });
  const voice = createVoiceService({ dataDir: config.dataDir, desktop: config.runtime === 'desktop', env, fetchImpl });
  const configSync = createConfigSyncReceiver({ home, credentials: deps.configSyncCredentials, magpie: deps.configSyncMagpie });
  const hostUpdate = createHostUpdateService({
    config,
    currentVersion: deps.currentVersion ?? '0.0.0',
    serverId: deps.serverId ?? (() => 'local'),
  });
  const prompts = createMagicPromptStore(config.dataDir);
  let usage: Promise<UsageAnalyticsStore> | null = null;
  let closed = false;

  const usageStore = () => {
    if (closed) throw fail(503, 'usage_unavailable', 'Usage analytics store is not available');
    usage ??= createUsageAnalyticsStore({
      cacheDbPath: config.usageAnalyticsDbPath,
      resolveSources: deps.usageSources ?? (() => resolveOpenCodeDbSources(env, home)),
    });
    return usage;
  };

  const llm = () => {
    if (!deps.llm) throw fail(503, 'runtime_unavailable', 'Agent runtime inference is not available');
    return deps.llm;
  };

  const customSummary = async () => {
    const saved = await settings.read();
    const baseURL = text(saved.summaryCustomBaseURL);
    const apiToken = text(saved.summaryCustomAPIToken);
    const modelID = text(saved.summaryCustomModelID) || text(saved.summaryModelID);
    return {
      saved,
      custom: saved.summaryModelMode === 'custom' && baseURL && apiToken && modelID ? { baseURL, apiToken, modelID } : null,
    };
  };

  async function completeCustom(target: { baseURL: string; apiToken: string; modelID: string }, messages: unknown[], maxTokens?: unknown) {
    const response = await fetchImpl(`${target.baseURL.replace(/\/+$/, '').replace(/\/chat\/completions$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${target.apiToken}` },
      body: JSON.stringify({ model: target.modelID, messages, ...(typeof maxTokens === 'number' ? { max_tokens: maxTokens } : {}) }),
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    });
    // Upstream bodies may echo the token; only the status is reported.
    if (!response.ok) throw fail(502, 'upstream_error', `Custom model returned HTTP ${response.status}`);
    const content = messageContent((await response.json()) as Body);
    if (!content) throw fail(502, 'upstream_error', 'Custom model returned no text');
    return content;
  }

  const providerModel = (input: Body, saved: Body) => {
    const providerID = text(input.preferredProviderID) || text(saved.summaryProviderID);
    const modelID = text(input.preferredModelID) || text(saved.summaryModelID);
    return text(input.model) || (providerID && modelID ? `${providerID}/${modelID}` : '');
  };

  async function generate(input: Body, signal: AbortSignal) {
    const prompt = text(input.prompt);
    if (!prompt) throw fail(400, 'validation_error', 'prompt is required');
    const { saved, custom } = await customSummary();
    const messages = [...(text(input.system) ? [{ role: 'system', content: text(input.system) }] : []), { role: 'user', content: prompt }];
    if (custom && !text(input.model)) {
      return { text: await completeCustom(custom, messages, input.maxOutputTokens), model: custom.modelID, source: 'summary-custom' };
    }
    const model = providerModel(input, saved);
    if (!model) throw fail(400, 'no_provider', 'No summary model is configured');
    const completion = await llm().complete({ model, messages }, signal);
    return { text: messageContent(completion), model, source: 'provider' };
  }

  function registerModels(router: GatewayRouter) {
    router.get('/api/yuri/llm/models', route(async () => json({ ok: true, ...(await llm().catalog()) })));
    router.post('/api/yuri/llm/chat/completions', route(async (ctx) => {
      const input = await body(ctx, 30 * 1024 * 1024);
      if (input.stream === true) throw fail(400, 'validation_error', 'This gateway is non-streaming; omit stream or set stream:false');
      if (!Array.isArray(input.messages) || !input.messages.length) throw fail(400, 'validation_error', 'messages is required');
      return json(await llm().complete(input, ctx.request.signal));
    }));
    router.get('/api/small-model', route(async (ctx) => {
      const { saved, custom } = await customSummary();
      const model = custom
        ? { providerID: 'custom', modelID: custom.modelID, source: 'summary-custom' }
        : (() => {
            const providerID = ctx.query.get('providerID') || text(saved.summaryProviderID);
            const modelID = ctx.query.get('modelID') || text(saved.summaryModelID);
            return providerID && modelID && deps.llm ? { providerID, modelID, source: 'summary-provider' } : null;
          })();
      return json({ available: Boolean(model), model });
    }));
    router.post('/api/small-model/generate', route(async (ctx) => json(await generate(await body(ctx), ctx.request.signal))));
    router.post('/api/small-model/test', route(async (ctx) => {
      const input = await body(ctx);
      const probe = [{ role: 'user', content: 'Reply with OK.' }];
      try {
        if (input.mode === 'provider') {
          await llm().complete({ model: `${text(input.providerID)}/${text(input.modelID)}`, messages: probe }, ctx.request.signal);
        } else {
          const target = { baseURL: text(input.baseURL), apiToken: text(input.apiToken), modelID: text(input.modelID) };
          if (!target.baseURL || !target.apiToken || !target.modelID) return json({ ok: false, code: 'baseURL' }, 400);
          await completeCustom(target, probe);
        }
        return json({ ok: true });
      } catch {
        return json({ ok: false, code: input.mode === 'provider' ? 'generation_failed' : 'baseURL' }, 400);
      }
    }));
    router.post('/api/small-model/custom-models', route(async (ctx) => {
      const models = await discoverCustomModels(await body(ctx), fetchImpl).catch(() => []);
      return json({ models });
    }));
  }

  let usageBackfillRunning = false;

  function registerMisc(router: GatewayRouter) {
    router.get('/api/usage/analytics', route(async (ctx) => {
      const query = (name: string) => ctx.query.get(name)?.trim() || undefined;
      const tz = query('tzOffsetMinutes');
      const store = await usageStore();
      const data = await store.getAnalytics({
        range: query('range'),
        groupBy: query('groupBy'),
        provider: query('provider'),
        model: query('model'),
        project: query('project'),
        refresh: ['1', 'true'].includes(ctx.query.get('refresh') ?? ''),
        tzOffsetMinutes: tz === undefined ? undefined : Number(tz),
      });
      // Defer backfill slightly so immediate follow-up UI requests are not stalled behind a synchronous SQLite scan.
      if (data.meta.backfilling && !usageBackfillRunning) {
        usageBackfillRunning = true;
        const timer = setTimeout(() => {
          void store.runBackfillChunk().catch(() => {}).finally(() => {
            usageBackfillRunning = false;
          });
        }, 250);
        timer.unref?.();
      }
      return json(data, 200, { 'Cache-Control': 'no-store' });
    }));

    router.get('/api/magic-prompts', route(async () => json(await prompts.read())));
    router.put('/api/magic-prompts/:id', route(async (ctx) => {
      const input = await body(ctx);
      if (typeof input.text !== 'string') throw fail(400, 'validation_error', 'text is required');
      return json(await prompts.set(ctx.params.id!, input.text));
    }));
    router.delete('/api/magic-prompts/:id', route(async (ctx) => json(await prompts.reset(ctx.params.id!))));
    router.delete('/api/magic-prompts', route(async () => json(await prompts.resetAll())));

    router.get('/api/remote-desktop', route(() => {
      const adapter = config.remoteDesktopAdapter;
      return json({ supported: Boolean(adapter?.supported), enabled: Boolean(adapter?.supported && adapter.enabled) });
    }));

    const browserHost = () => {
      if (!deps.browserProviders) {
        throw fail(503, 'CATALOG_UNAVAILABLE', 'Yuri could not read the browser provider catalog.');
      }
      return deps.browserProviders;
    };
    router.get('/api/browser-providers', route(async () => json(await browserHost().catalog())));
    router.put('/api/browser-providers/selection', route(async (ctx) => {
      const id = text((await body(ctx, 4096)).id);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
        throw fail(400, 'INVALID_SELECTION', 'id is required and must be a browser provider id. The selection was not changed.');
      }
      return json({ selectedId: await browserHost().select(id) });
    }));
    router.post('/api/browser-providers/actions', route(async (ctx) => {
      const input = await body(ctx, 64 * 1024);
      return json({ ok: true, ...(await browserHost().dispatch(input, ctx.request.signal)) });
    }));

    router.get('/api/yuri/onboarding/desktop-tools', route(async (ctx) => {
      const auth = ctx.auth;
      if (!auth?.authenticated || auth.method === 'none' || auth.method === 'url-token') {
        throw fail(401, 'authentication_required', 'Authentication required');
      }
      return json({ tools: await detectDesktopTools(home, env) }, 200, { 'Cache-Control': 'no-store' });
    }));

    router.get('/api/yuri/update-check', route(async (ctx) => {
      if (!deps.checkForUpdates) return json({ available: false, error: 'Update discovery is not available on this host' }, 501);
      return json(await deps.checkForUpdates(Object.fromEntries(ctx.query)));
    }));
    router.post('/api/yuri/update-install', route(() => json({ error: 'update_plan_required', endpoint: '/api/system/update' }, 409)));

    // Answered here so these paths never fall through to the runtime pass-through.
    router.all('/api/yuri/history-import/*', route(() => json({ error: 'history_import_unavailable' }, 501)));
  }

  function register(router: GatewayRouter) {
    registerModels(router);
    quota.register(router);
    voice.register(router);
    configSync.register(router);
    hostUpdate.register(router);
    registerMisc(router);
  }

  async function close() {
    closed = true;
    const store = await usage?.catch(() => null);
    store?.close();
    usage = null;
  }

  return {
    register,
    close,
    quota,
    prompts,
    configSync,
    /** In-process access for the embedding host, which has no HTTP identity to present. */
    hostUpdate: { get: hostUpdate.get, start: hostUpdate.start, isBusy: hostUpdate.isBusy, progress: hostUpdate.progress },
  };
}

export type OpsService = ReturnType<typeof createOpsService>;
