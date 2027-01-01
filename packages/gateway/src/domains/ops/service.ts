import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { GatewayConfigData } from '../../core/config.ts';
import type { GatewayRouter, RouteContext } from '../../core/router.ts';
import { createRemoteClientStore, isClientActive } from '../auth/client-auth.ts';
import { readJsonObject, writeFileAtomic, type SettingsStore } from '../config/settings-store.ts';
import type { LlmDelegate } from '../llm/index.ts';
import { body, fail, isRecord, json, route, text, type Body } from '../workspace/http.ts';
import {
  createConfigSyncReceiver,
  createDefaultCredentialsTransfer,
  createDefaultMagpieTransfer,
  type ConfigSyncRuntimeRequest,
  type ConfigSyncTransfer,
} from './config-sync.ts';
import { createHostUpdateService } from './host-update.ts';
import { createQuotaService, type QuotaServiceDeps } from './quota.ts';
import { createRemoteDesktopService } from './remote-desktop.ts';
import { createSmallModelService, type SmallModelDeps } from './small-model.ts';
import {
  createUsageAnalyticsStore,
  resolveOpenCodeDbSources,
  type UsageAnalyticsProvider,
  type UsageAnalyticsStore,
} from './usage-analytics.ts';
import { createVoiceService, type VoiceDeps } from './voice.ts';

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

export type { LlmDelegate };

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
  readonly defaultModel?: SmallModelDeps['defaultModel'];
  readonly providerTransport?: SmallModelDeps['providerTransport'];
  readonly browserProviders?: BrowserProviderHost;
  readonly readCredentials?: QuotaServiceDeps['readCredentials'];
  readonly readProviderConfigs?: QuotaServiceDeps['readProviderConfigs'];
  readonly runtimeRequest?: ConfigSyncRuntimeRequest;
  readonly configSyncCredentials?: ConfigSyncTransfer;
  readonly configSyncMagpie?: ConfigSyncTransfer;
  readonly usageSources?: () => string[];
  readonly currentVersion?: string;
  readonly serverId?: () => Promise<string> | string;
  readonly checkForUpdates?: (query: Record<string, string>) => Promise<unknown>;
  readonly onSpeechSettingsChanged?: () => void;
  readonly voiceConfigLocations?: VoiceDeps['configLocations'];
  readonly initialAsrPlugins?: VoiceDeps['initialAsrPlugins'];
  readonly isOwner?: (ctx: RouteContext) => boolean | Promise<boolean>;
}

export function createOpsService(deps: OpsServiceDeps) {
  const { config, settings } = deps;
  const home = deps.home ?? os.homedir();
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const quota = createQuotaService({
    dataDir: config.dataDir, home, env, fetchImpl, settings,
    readCredentials: deps.readCredentials, readProviderConfigs: deps.readProviderConfigs,
  });
  const voice = createVoiceService({
    dataDir: config.dataDir,
    desktop: config.runtime === 'desktop',
    env,
    fetchImpl,
    home,
    configLocations: deps.voiceConfigLocations,
    initialAsrPlugins: deps.initialAsrPlugins,
    onSpeechSettingsChanged: deps.onSpeechSettingsChanged,
  });
  const remoteDesktop = createRemoteDesktopService({ config });
  const configSync = createConfigSyncReceiver({
    home,
    dataDir: config.dataDir,
    fetchImpl,
    remoteHostsAdapter: config.remoteHostsAdapter,
    credentials:
      deps.configSyncCredentials ??
      createDefaultCredentialsTransfer({ home, env, runtimeRequest: deps.runtimeRequest }),
    magpie: deps.configSyncMagpie ?? createDefaultMagpieTransfer({ home, env }),
  });
  const hostUpdate = createHostUpdateService({
    config,
    currentVersion: deps.currentVersion ?? '0.0.0',
    serverId: deps.serverId ?? (() => 'local'),
  });
  const prompts = createMagicPromptStore(config.dataDir);
  const smallModel = createSmallModelService({ settings, llm: deps.llm, fetchImpl, defaultModel: deps.defaultModel, providerTransport: deps.providerTransport });
  const remoteClients = createRemoteClientStore(path.join(config.dataDir, 'remote-clients.json'));
  let usage: Promise<UsageAnalyticsStore> | null = null;
  let usageInstance: UsageAnalyticsStore | null = null;
  let boundSwarmUsage: UsageAnalyticsProvider | null = null;
  let boundSwarmLedgerId: string | undefined;
  let swarmBindingGeneration = 0;
  let swarmBindingAbort = new AbortController();
  let closed = false;

  const setSwarmUsage = (next: UsageAnalyticsProvider | null): void => {
    const nextLedgerId = next?.ledgerId;
    if (next === boundSwarmUsage && nextLedgerId === boundSwarmLedgerId) return;
    swarmBindingGeneration += 1;
    boundSwarmUsage = next;
    boundSwarmLedgerId = nextLedgerId;
    const prevAbort = swarmBindingAbort;
    swarmBindingAbort = new AbortController();
    prevAbort.abort(new Error('Swarm account binding changed'));
    usageInstance?.setSwarmUsage(next);
  };

  /**
   * 仅本机授权 owner 可访问账户级跨机统计；旧配对（pairing）、旧 Relay 隧道（x-yuri-relay-connection / usesRelay）、
   * url-token、无认证 none 或非本机/非密码桌面 bearer 客户端一律 fail-closed 返回 false。
   */
  const isLocalAuthorizedOwner = async (ctx: RouteContext): Promise<boolean> => {
    if (ctx.headers.has('x-yuri-relay-connection')) return false;
    if (deps.isOwner) return Boolean(await deps.isOwner(ctx));
    const auth = ctx.auth;
    if (!auth?.authenticated || auth.usesRelay === true) return false;
    if (auth.method === 'url-token' || auth.method === 'pairing' || auth.method === 'none') return false;
    if (!auth.clientId) {
      return (
        auth.method === 'cookie' ||
        (auth.method === 'loopback' && !ctx.headers.has('authorization') && !ctx.query.has('yuri_url_token'))
      );
    }
    if (auth.method !== 'bearer') return false;
    try {
      const client = await remoteClients.get(auth.clientId);
      if (!client || !isClientActive(client) || client.usesRelay) return false;
      return client.clientKind === 'desktop-local' || (client.clientKind === 'desktop' && client.authMethod === 'password');
    } catch {
      return false;
    }
  };

  const raceWithAbort = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (!signal) return promise;
    if (signal.aborted) {
      promise.catch(() => {});
      return Promise.reject(fail(409, 'account_changed', 'Account changed during usage analytics read'));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        promise.catch(() => {});
        reject(fail(409, 'account_changed', 'Account changed during usage analytics read'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  };

  const usageStore = () => {
    if (closed) throw fail(503, 'usage_unavailable', 'Usage analytics store is not available');
    usage ??= createUsageAnalyticsStore({
      cacheDbPath: config.usageAnalyticsDbPath,
      resolveSources: deps.usageSources ?? (() => resolveOpenCodeDbSources(env, home)),
      swarmUsage: boundSwarmUsage,
    }).then((store) => {
      usageInstance = store;
      store.setSwarmUsage(boundSwarmUsage);
      return store;
    });
    return usage;
  };

  const llm = () => {
    if (!deps.llm) throw fail(503, 'runtime_unavailable', 'Agent runtime inference is not available');
    return deps.llm;
  };

  function registerModels(router: GatewayRouter) {
    router.get('/api/yuri/llm/models', route(async (ctx) => json({ ok: true, ...(await llm().catalog(ctx.request.signal)) })));
    router.post('/api/yuri/llm/chat/completions', route(async (ctx) => {
      const input = await body(ctx, 30 * 1024 * 1024);
      if (input.stream === true) throw fail(400, 'validation_error', 'This gateway is non-streaming; omit stream or set stream:false');
      if (!Array.isArray(input.messages) || !input.messages.length) throw fail(400, 'validation_error', 'messages is required');
      return json(await llm().complete(input, ctx.request.signal));
    }));
    router.get('/api/small-model', route(async (ctx) => {
      const query = (name: string) => ctx.query.get(name) || undefined;
      const model = await smallModel.describe({
        directory: query('directory'),
        preferredProviderID: query('providerID'),
        preferredModelID: query('modelID'),
        purpose: query('purpose'),
      }, ctx.request.signal);
      return json({ available: Boolean(model), model });
    }));
    router.post('/api/small-model/generate', route(async (ctx) => json(await smallModel.generate(await body(ctx), ctx.request.signal))));
    router.post('/api/small-model/test', route(async (ctx) => {
      const result = await smallModel.test(await body(ctx), ctx.request.signal);
      return json(result, result.ok ? 200 : 400);
    }));
    router.post('/api/small-model/custom-models', route(async (ctx) => json({ models: await smallModel.listCustomModels(await body(ctx), ctx.request.signal) })));
  }

  let usageBackfillRunning = false;

  function registerMisc(router: GatewayRouter) {
    router.get('/api/usage/analytics', route(async (ctx) => {
      const query = (name: string) => ctx.query.get(name)?.trim() || undefined;
      const tz = query('tzOffsetMinutes');
      const startGen = swarmBindingGeneration;
      const bindingSignal = swarmBindingAbort.signal;
      const allowSwarm = await isLocalAuthorizedOwner(ctx);
      if (allowSwarm && (swarmBindingGeneration !== startGen || bindingSignal.aborted)) {
        return json({ error: 'account_changed', code: 'account_changed', message: 'Account changed during usage analytics read' }, 409, { 'Cache-Control': 'no-store' });
      }
      const store = await usageStore();
      let data: Awaited<ReturnType<UsageAnalyticsStore['getAnalytics']>>;
      try {
        data = await raceWithAbort(
          store.getAnalytics(
            {
              range: query('range'),
              groupBy: query('groupBy'),
              provider: query('provider'),
              model: query('model'),
              project: query('project'),
              refresh: ['1', 'true'].includes(ctx.query.get('refresh') ?? ''),
              tzOffsetMinutes: tz === undefined ? undefined : Number(tz),
            },
            { allowSwarm },
          ),
          allowSwarm ? bindingSignal : undefined,
        );
      } catch (error) {
        if (allowSwarm && (swarmBindingGeneration !== startGen || bindingSignal.aborted)) {
          return json({ error: 'account_changed', code: 'account_changed', message: 'Account changed during usage analytics read' }, 409, { 'Cache-Control': 'no-store' });
        }
        throw error;
      }
      if (allowSwarm && (swarmBindingGeneration !== startGen || bindingSignal.aborted)) {
        return json({ error: 'account_changed', code: 'account_changed', message: 'Account changed during usage analytics read' }, 409, { 'Cache-Control': 'no-store' });
      }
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
    remoteDesktop.register(router);
    configSync.register(router);
    hostUpdate.register(router);
    registerMisc(router);
  }

  async function close() {
    closed = true;
    setSwarmUsage(null);
    remoteDesktop.stopAll();
    const store = await usage?.catch(() => null);
    store?.close();
    usage = null;
    usageInstance = null;
  }

  return {
    register,
    close,
    setSwarmUsage,
    quota,
    voice,
    prompts,
    configSync,
    smallModel,
    remoteDesktop,
    generateSummary: smallModel.generate,
    describeSmallModel: smallModel.describe,
    /** In-process access for the embedding host, which has no HTTP identity to present. */
    hostUpdate: {
      get: hostUpdate.get,
      start: hostUpdate.start,
      isBusy: hostUpdate.isBusy,
      progress: hostUpdate.progress,
      getCachedState: hostUpdate.getCachedState,
      subscribe: hostUpdate.subscribe,
    },
  };
}

export type OpsService = ReturnType<typeof createOpsService>;
