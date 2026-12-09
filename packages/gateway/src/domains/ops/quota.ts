import { guard } from 'radashi';
import fs from 'node:fs';
import path from 'node:path';
import type { GatewayRouter } from '../../core/router.ts';
import { body, fail, isRecord, json, requestDirectory, route, text } from '../workspace/http.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import { fetchMagpieQuotas, MagpieError, refreshMagpieQuota } from './magpie-quota.ts';
import {
  createQuotaRegistry,
  fetchOllamaUsage,
  fetchOpenCodeGoDashboard,
  importCursorCredential,
  quotaResult,
  validateCursorCredential,
  type ProviderCredentials,
  type QuotaDeps,
} from './quota-providers.ts';

const MANAGED = ['opencode-go', 'ollama-cloud', 'cursor'] as const;
type ManagedId = (typeof MANAGED)[number];

const clean = (value: unknown) => (typeof value === 'string' && !/[\r\n]/.test(value) ? value.trim() : '');

const normalizers: Record<ManagedId, (value: Record<string, unknown>) => Record<string, string> | null> = {
  'opencode-go': (value) => {
    const workspaceId = clean(value.workspaceId);
    const authCookie = clean(value.authCookie).replace(/^auth=/, '').trim();
    return workspaceId && authCookie ? { workspaceId, authCookie } : null;
  },
  'ollama-cloud': (value) => {
    const cookie = clean(value.cookie);
    return cookie ? { cookie } : null;
  },
  cursor: (value) => {
    const accessToken = clean(value.accessToken);
    const refreshToken = clean(value.refreshToken);
    return accessToken || refreshToken ? { accessToken, refreshToken } : null;
  },
};

const isManaged = (id: string): id is ManagedId => (MANAGED as readonly string[]).includes(id);

export interface QuotaServiceDeps {
  readonly dataDir: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fetchImpl: typeof fetch;
  readonly settings: SettingsStore;
  readonly readCredentials?: () => Promise<ProviderCredentials>;
  readonly readProviderConfigs?: (directory?: string) => Promise<Record<string, Record<string, unknown>>>;
}

export function createQuotaService(deps: QuotaServiceDeps) {
  const directory = path.join(deps.dataDir, 'quota');
  const file = (id: ManagedId) => path.join(directory, `${id}.json`);

  const readManaged = (id: string): Record<string, string> | null => {
    if (!isManaged(id)) return null;
    return guard(() => normalizers[id](JSON.parse(fs.readFileSync(file(id), 'utf8')))) ?? null;
  };

  const writeManaged = (id: string, value: Record<string, string>) => {
    if (!isManaged(id)) throw new Error('Unsupported credential provider');
    const credential = normalizers[id](value);
    if (!credential) throw new Error('Invalid credential');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(directory, 0o700);
    const temporary = `${file(id)}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(credential, null, 2), { mode: 0o600 });
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, file(id));
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  };

  /** The only credential projection that may reach a client. */
  const status = (id: ManagedId) => {
    const credential = readManaged(id);
    if (!credential) return { configured: false };
    return {
      configured: true,
      ...(id === 'opencode-go' ? { workspaceId: credential.workspaceId } : {}),
      ...(id === 'cursor' ? { hasRefreshToken: Boolean(credential.refreshToken) } : {}),
      secretMasked: '••••••••',
    };
  };

  const quotaDeps: QuotaDeps = {
    fetchImpl: deps.fetchImpl,
    home: deps.home,
    env: deps.env,
    readManaged,
    writeManaged,
    readCredentials:
      deps.readCredentials ??
      (async () => {
        throw new Error('Unable to read OpenCode credentials');
      }),
  };
  const registry = createQuotaRegistry(quotaDeps);
  const magpieDeps = {
    fetchImpl: deps.fetchImpl,
    home: deps.home,
    env: deps.env,
    readCredentials: quotaDeps.readCredentials,
    readProviderConfigs: deps.readProviderConfigs ?? (async () => ({})),
  };

  const validators: Record<ManagedId, (credential: Record<string, string>) => Promise<unknown>> = {
    'opencode-go': (c) => fetchOpenCodeGoDashboard(quotaDeps, c),
    'ollama-cloud': (c) => fetchOllamaUsage(quotaDeps, c),
    cursor: (c) => validateCursorCredential(quotaDeps, c),
  };

  async function listConfigured() {
    const results = await Promise.all(
      registry.map(async (provider) => ((await provider.isConfigured().catch(() => false)) ? provider.id : null)),
    );
    return results.filter((id): id is string => id !== null);
  }

  async function fetchFor(id: string) {
    const provider = registry.find((entry) => entry.id === id);
    if (!provider) return quotaResult(id, id, { ok: false, configured: false, error: 'Unsupported provider' });
    try {
      return await provider.fetchQuota();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Request failed';
      // An unreachable credential source says nothing about whether the provider is configured.
      return quotaResult(provider.id, provider.name, {
        ok: false,
        configured: message !== 'Unable to read OpenCode credentials',
        error: message,
      });
    }
  }

  const credentialFailure = (error: unknown) =>
    json({ code: 'INVALID_CREDENTIAL', error: error instanceof Error ? error.message : 'Credential validation failed' }, 400);

  const managedId = (id: string | undefined): ManagedId => {
    if (!id || !isManaged(id)) throw fail(404, 'UNSUPPORTED_PROVIDER', 'Unsupported credential provider');
    return id;
  };

  const manualUrl = async () => text((await deps.settings.read()).magpieUsageUrl);

  function register(router: GatewayRouter) {
    router.get('/api/quota/magpie', route(async (ctx) => {
      try {
        return json(await fetchMagpieQuotas(magpieDeps, {
          directory: requestDirectory(ctx) || undefined,
          manualURL: await manualUrl(),
          refresh: ctx.query.get('refresh') === '1',
        }));
      } catch {
        return json({ error: 'Unable to discover Magpie quota sources' }, 502);
      }
    }));
    router.post('/api/quota/magpie/refresh', route(async (ctx) => {
      const input = await body(ctx, 16 * 1024);
      try {
        return json(await refreshMagpieQuota(magpieDeps, {
          directory: text(input.directory) || requestDirectory(ctx) || undefined,
          manualURL: await manualUrl(),
          sourceId: text(input.sourceId),
          provider: text(input.provider),
          user: typeof input.user === 'string' ? input.user : '',
        }));
      } catch (error) {
        const known = error instanceof MagpieError ? error : new MagpieError('Unable to refresh Magpie quota');
        return json(
          { code: known.code, error: known.message, ...(known.clearPrevious ? { clearPrevious: true } : {}) },
          known.status,
        );
      }
    }));
    router.get('/api/quota/providers', route(async () => json({ providers: await listConfigured() })));
    router.get('/api/quota/credentials/:providerId', route((ctx) => json(status(managedId(ctx.params.providerId)))));
    router.put('/api/quota/credentials/:providerId', route(async (ctx) => {
      const id = managedId(ctx.params.providerId);
      const input = await body(ctx, 16 * 1024);
      const credential = isRecord(input) ? normalizers[id](input) : null;
      if (!credential) return credentialFailure(new Error('Invalid credential'));
      try {
        await validators[id](credential);
        writeManaged(id, credential);
        return json(status(id));
      } catch (error) {
        return credentialFailure(error);
      }
    }));
    router.post('/api/quota/credentials/:providerId/validate', route(async (ctx) => {
      const id = managedId(ctx.params.providerId);
      const credential = readManaged(id);
      if (!credential) return json({ code: 'NOT_CONFIGURED', error: 'Not configured' }, 404);
      try {
        await validators[id](credential);
        return json({ valid: true });
      } catch (error) {
        return credentialFailure(error);
      }
    }));
    router.post('/api/quota/credentials/:providerId/import', route(async (ctx) => {
      const id = managedId(ctx.params.providerId);
      if (id !== 'cursor') return json({ code: 'IMPORT_UNAVAILABLE', error: 'Import unavailable' }, 404);
      try {
        await importCursorCredential(quotaDeps);
        return json(status(id));
      } catch (error) {
        return credentialFailure(error);
      }
    }));
    router.delete('/api/quota/credentials/:providerId', route((ctx) => {
      fs.rmSync(file(managedId(ctx.params.providerId)), { force: true });
      return json({ configured: false });
    }));
    router.get('/api/quota/:providerId', route(async (ctx) => json(await fetchFor(ctx.params.providerId!))));
  }

  return { register, listConfigured, providerIds: registry.map((p) => p.id) };
}
