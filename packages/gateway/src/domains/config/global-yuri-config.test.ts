import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayConfigLive, type GatewayConfigData } from '../../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive } from '../../core/event-bus.ts';
import { GatewayRouter } from '../../core/router.ts';
import { SqliteManagerLive } from '../../core/sqlite.ts';
import type { CanonicalEvent } from '../../core/types.ts';
import { makeYuriPluginHostLive, YuriPluginHost } from '../../plugins/plugin-host.ts';
import { makeRuntimeSupervisorLive, registerRuntimeRoutes, RuntimeSupervisor } from '../../runtime/supervisor.ts';
import type { Context } from '../swarm/contracts.ts';
import { createConfig } from '../swarm/config/index.ts';
import { createTestNetwork, createTestReplica, makeIdentity } from '../swarm/config/test-helpers.ts';
import { createConfigService } from './service.ts';
import { createSettingsStore } from './settings-store.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setupIntegratedGateway(options?: {
  nativeJsonc?: string;
  existingLocalYuri?: string;
  catalogPlugins?: ReadonlyArray<Record<string, unknown>>;
}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-global-yuri-')));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

  const home = path.join(root, 'home');
  const nativeConfigDir = path.join(home, '.config', 'opencode');
  const dataDirA = path.join(root, 'yuri-a');
  const dataDirB = path.join(root, 'yuri-b');
  const yuriConfigDir = path.join(dataDirA, 'yuri-config');
  fs.mkdirSync(nativeConfigDir, { recursive: true });
  fs.mkdirSync(dataDirA, { recursive: true });
  fs.mkdirSync(dataDirB, { recursive: true });

  const nativeJsoncPath = path.join(nativeConfigDir, 'opencode.jsonc');
  if (options?.nativeJsonc !== undefined) {
    fs.writeFileSync(nativeJsoncPath, options.nativeJsonc, 'utf8');
  }
  const localYuriPath = path.join(yuriConfigDir, 'yuri.jsonc');
  if (options?.existingLocalYuri !== undefined) {
    fs.mkdirSync(yuriConfigDir, { recursive: true });
    fs.writeFileSync(localYuriPath, options.existingLocalYuri, 'utf8');
  }

  const layer = makeYuriPluginHostLive({
    configLocations: () => ({ configDir: nativeConfigDir, customPath: null }),
    yuriConfigDir,
    isolateNative: true,
    getNpmInfo: async () => ({ ok: true, latest: '2.0.0', versions: ['1.0.0', '2.0.0'] }),
  }).pipe(
    Layer.provideMerge(
      makeRuntimeSupervisorLive({
        reapIntervalMs: 0,
        catalog: options?.catalogPlugins ? { plugins: options.catalogPlugins } : undefined,
      }),
    ),
    Layer.provideMerge(CanonicalEventBusLive),
    Layer.provideMerge(
      Layer.mergeAll(
        GatewayConfigLive({ dataDir: dataDirA, opencodeWorkspaceDir: dataDirA, runtime: 'test' }),
        SqliteManagerLive,
      ),
    ),
  );
  const runtime = ManagedRuntime.make(layer);
  cleanups.push(() => runtime.dispose());

  const supervisor = await runtime.runPromise(Effect.service(RuntimeSupervisor));
  const pluginHost = await runtime.runPromise(Effect.service(YuriPluginHost));
  const bus = await runtime.runPromise(Effect.service(CanonicalEventBus));

  const gatewayConfig = {
    dataDir: dataDirA,
    settingsPath: path.join(dataDirA, 'settings.json'),
    runtime: 'test',
    opencodeMode: 'builtin',
    opencodePinnedVersion: '2.2.1',
    opencodeWorkspaceDir: dataDirA,
  } as unknown as GatewayConfigData;
  const settings = createSettingsStore(gatewayConfig);

  const configService = createConfigService({
    config: gatewayConfig,
    settings,
    homeDir: home,
    opencodeConfigDir: nativeConfigDir,
    yuriConfigDir,
    pluginHost,
  });

  const router = new GatewayRouter();
  registerRuntimeRoutes(router, supervisor);
  configService.register(router);
  pluginHost.attach(router);

  const replica = createTestReplica();
  const ctxA: Context = { network: createTestNetwork(makeIdentity('dev-a')), replica, dataDir: dataDirA };
  const ctxB: Context = { network: createTestNetwork(makeIdentity('dev-b')), replica, dataDir: dataDirB };

  const call = async (method: string, urlPath: string, body?: unknown, headers?: Record<string, string>) => {
    const res = await runtime.runPromise(
      router.handle(
        new Request(`http://gateway.test${urlPath}`, {
          method,
          headers: {
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(headers ?? {}),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      ),
    );
    const text = await res.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, text, data: data as Record<string, any>, headers: res.headers };
  };

  const events: CanonicalEvent[] = [];
  const unsubEvents = bus.onEvent?.((ev) => events.push(ev));
  cleanups.push(() => {
    unsubEvents?.();
  });

  return {
    root,
    home,
    nativeConfigDir,
    nativeJsoncPath,
    dataDirA,
    dataDirB,
    yuriConfigDir,
    localYuriPath,
    pluginHost,
    configService,
    ctxA,
    ctxB,
    call,
    events,
  };
}

describe('GET/PUT /api/config/global/yuri, legacy migration, pluginHost consistency, and Swarm sync isolation', () => {
  it('round-trips user-entered plugin options through the raw editor, plugin settings and a second device', async () => {
    const h = await setupIntegratedGateway({ nativeJsonc: '{}' });
    const a = createConfig(h.ctxA, { watchFile: false });
    const b = createConfig(h.ctxB, { watchFile: false });
    cleanups.push(() => a.close(), () => b.close());
    h.configService.setSwarmConfig(a);
    await h.call('GET', '/api/config/global/yuri');
    const options = { apiKey: 'fixture-only', endpoint: 'https://example.invalid', memoryEnabled: true };
    const content = JSON.stringify({ plugins: [{ package: 'demo-plugin', options }] });
    const saved = await h.call('PUT', '/api/config/global/yuri', { content });
    expect(saved.status).toBe(200);
    expect(b.getSnapshot().config.plugins['demo-plugin']?.options).toEqual(options);
    const list = (await h.call('GET', '/api/config/plugins')).data.entries;
    const next = { ...options, apiKey: 'fixture-edited' };
    expect((await h.call('PATCH', `/api/config/plugins/entry/${encodeURIComponent(list[0].id)}`, { options: next })).status).toBe(200);
    expect(b.getSnapshot().config.plugins['demo-plugin']?.options).toEqual(next);
    expect((await h.call('POST', '/api/config/plugins/entry', { spec: 'second', options })).status).toBe(200);
    expect(b.getSnapshot().config.plugins.second?.options).toEqual(options);
    expect(JSON.parse(b.readRawFile().content).plugins).toContainEqual({ package: 'demo-plugin', options: next });
    expect(JSON.stringify(h.events)).not.toContain('fixture-edited');
  });
  it('compacts the previous generated format once without reimporting deleted plugins', async () => {
    const h = await setupIntegratedGateway({ nativeJsonc: '{"plugins":["removed"]}' });
    const original = JSON.stringify({ version: 1, providers: {}, plugins: {
      first: { package: 'first', enabled: true },
      second: { package: 'second', enabled: false },
      custom: { package: 'third', enabled: true, options: { theme: 'dark' } },
    } });
    fs.writeFileSync(h.localYuriPath, original);
    fs.writeFileSync(path.join(h.yuriConfigDir, '.opencode-migration.json'), '{"version":1,"status":"completed"}');
    const text = (await h.call('GET', '/api/config/global/yuri')).data.content;
    expect(JSON.parse(text)).toEqual({ plugins: ['first', '-second', { id: 'custom', package: 'third', options: { theme: 'dark' } }] });
    expect(fs.readFileSync(`${h.localYuriPath}.yuri.backup`, 'utf8')).toBe(original);
    expect((await h.call('GET', '/api/config/global/yuri')).data.content).toBe(text);
  });
  it('keeps inline comments, disabled strings, options and trailing commas when editing from the plugin UI', async () => {
    const h = await setupIntegratedGateway({ nativeJsonc: '{}' });
    const content = '{\n  "plugins": [\n    "-first", // keep first\n    "last", // keep last\n  ],\n}\n';
    expect((await h.call('PUT', '/api/config/global/yuri', { content })).status).toBe(200);
    const first = (await h.call('GET', '/api/config/plugins')).data.entries[0];
    expect(first).toMatchObject({ spec: 'first', enabled: false });
    expect((await h.call('POST', '/api/config/plugins/entry', { spec: 'extra' })).status).toBe(200);
    const url = `/api/config/plugins/entry/${encodeURIComponent(first.id)}`;
    expect((await h.call('PATCH', url, { enabled: true })).status).toBe(200);
    const text = (await h.call('GET', '/api/config/global/yuri')).data.content;
    expect(text).toContain('"first", // keep first');
    expect(text).toContain('"last", // keep last');
    expect(text).toContain('"extra",');
    expect((await h.call('DELETE', url)).status).toBe(200);
    expect((await h.call('GET', '/api/config/global/yuri')).data.content).toContain('// keep last');
  });
  it('migrates OpenCode plugins (object + disabled), providers, mcp, agents into <dataDir>/yuri-config/yuri.jsonc without touching native files or copying secrets', async () => {
    const nativeOriginal = `{
  // native user comment MUST remain untouched
  "plugins": [
    "@demo/active-pkg@1.0.0",
    "-builtin.provider.example",
    ["@demo/tuple-pkg@1.0.0", { "theme": "dark", "apiKey": "sk-tuple-secret-111" }],
    { "package": "@demo/disabled-pkg@1.0.0", "enabled": false, "options": { "mode": "safe", "token": "sk-plugin-secret-222" } }
  ],
  "provider": {
    "work": {
      "name": "Work Gateway",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:3425/v1" },
      "apiKey": "sk-provider-secret-333",
      "models": { "gpt-work": { "name": "GPT Work" } }
    },
    "openai": {
      "models": { "gpt-5": { "name": "GPT 5" } },
      "options": { "timeout": 30000, "apiKey": "sk-openai-inline-444" }
    }
  },
  "mcp": {
    "servers": {
      "docs": {
        "type": "remote",
        "url": "https://mcp.example.com",
        "headers": { "Authorization": "Bearer mcp-bearer-secret-555", "X-Client": "yuri" },
        "environment": { "API_TOKEN": "ghp_mcp_env_secret_666", "LOG_LEVEL": "info" },
        "oauth": { "clientId": "cid-1", "clientSecret": "oauth-secret-777" }
      }
    }
  },
  "agent": {
    "reviewer": {
      "description": "Strict code reviewer",
      "model": "work/gpt-work",
      "system": "Review carefully"
    }
  }
}
`;
    const h = await setupIntegratedGateway({ nativeJsonc: nativeOriginal });

    // The legacy route remains callable but is not listed as a second editor.
    const listRes = await h.call('GET', '/api/config/global');
    expect(listRes.status).toBe(200);
    expect(listRes.data.targets).toContainEqual({ target: 'yuri', fileName: 'yuri.jsonc' });
    expect(listRes.data.targets).not.toContainEqual(expect.objectContaining({ target: 'opencode' }));

    // 2. GET /api/config/global/yuri returns NSH-compatible shape with fileName yuri.jsonc
    const yuriRes = await h.call('GET', '/api/config/global/yuri');
    expect(yuriRes.status).toBe(200);
    expect(yuriRes.data.target).toBe('yuri');
    expect(yuriRes.data.fileName).toBe('yuri.jsonc');
    expect(typeof yuriRes.data.content).toBe('string');

    // Also verify compat entry GET /api/config/global/opencode reads the same yuri.jsonc
    const compatRes = await h.call('GET', '/api/config/global/opencode');
    expect(compatRes.status).toBe(200);
    expect(compatRes.data.target).toBe('opencode');
    expect(compatRes.data.fileName).toBe('yuri.jsonc');
    expect(compatRes.data.content).toBe(yuriRes.data.content);

    // 3. Verify all migrated sections and disabled plugin preserved, zero plaintext secrets copied
    const parsed = JSON.parse(yuriRes.data.content);
    expect(parsed.plugins).toEqual([
      '@demo/active-pkg@1.0.0', '-builtin.provider.example',
      { package: '@demo/tuple-pkg@1.0.0', options: { theme: 'dark' } },
      { package: '@demo/disabled-pkg@1.0.0', enabled: false, options: { mode: 'safe' } },
    ]);
    expect(parsed.providers.work).toMatchObject({
      baseURL: 'http://127.0.0.1:3425/v1',
      apiKey: { secretRef: 'provider/work' },
      enabled: true,
    });
    expect(parsed.preferences?.providerModels?.openai?.['gpt-5']).toMatchObject({ name: 'GPT 5' });
    expect(parsed.mcp.docs).toMatchObject({
      type: 'remote',
      url: 'https://mcp.example.com',
      headers: { 'X-Client': 'yuri' },
      environment: { LOG_LEVEL: 'info' },
      oauth: { clientId: 'cid-1' },
    });
    expect(parsed.agents.reviewer).toMatchObject({
      description: 'Strict code reviewer',
      model: 'work/gpt-work',
      system: 'Review carefully',
    });

    // Plugins include active, tuple, and disabled entries!
    const pluginsRes = await h.call('GET', '/api/config/plugins');
    expect(pluginsRes.status).toBe(200);
    const bySpec = new Map<string, any>(pluginsRes.data.entries.map((e: any) => [e.spec, e]));
    expect(bySpec.get('@demo/active-pkg@1.0.0')).toMatchObject({ enabled: true });
    expect(bySpec.get('builtin.provider.example')).toMatchObject({ enabled: false });
    expect(bySpec.get('@demo/tuple-pkg@1.0.0')).toMatchObject({ enabled: true, options: { theme: 'dark' } });
    expect(bySpec.get('@demo/disabled-pkg@1.0.0')).toMatchObject({ enabled: false, options: { mode: 'safe' } });

    expect((await h.call('PATCH', '/api/config/mcp/docs', { enabled: false })).status).toBe(200);
    expect(JSON.parse((await h.call('GET', '/api/config/global/yuri')).data.content).mcp.docs.enabled).toBe(false);

    // No raw secrets anywhere in yuri.jsonc!
    const diskYuri = fs.readFileSync(h.localYuriPath, 'utf8');
    for (const secret of [
      'sk-tuple-secret-111',
      'sk-plugin-secret-222',
      'sk-provider-secret-333',
      'sk-openai-inline-444',
      'mcp-bearer-secret-555',
      'ghp_mcp_env_secret_666',
      'oauth-secret-777',
    ]) {
      expect(diskYuri).not.toContain(secret);
    }

    // Native opencode.jsonc is byte-identical!
    expect(fs.readFileSync(h.nativeJsoncPath, 'utf8')).toBe(nativeOriginal);
  });

  it('prefers existing Yuri settings, never resurrects deleted items after restart, and retries cleanly after failure', async () => {
    const brokenNative = '{ "plugins": [ broken jsonc ';
    const existingYuri = JSON.stringify(
      {
        version: 1,
        providers: {
          work: { baseURL: 'http://127.0.0.1:9999/v1', enabled: true },
        },
        plugins: {
          'demo-keep': { package: '@demo/keep@2.0.0', enabled: false, options: { custom: true } },
        },
        agents: {
          reviewer: { description: 'Yuri reviewer wins', system: 'Yuri prompt' },
        },
      },
      null,
      2,
    );

    // 1. Broken native config -> migration fails safely without corrupting existing yuri.jsonc
    const h = await setupIntegratedGateway({ nativeJsonc: brokenNative, existingLocalYuri: existingYuri });
    const beforeFix = await h.call('GET', '/api/config/global/yuri');
    expect(beforeFix.status).toBe(200);
    expect(JSON.parse(beforeFix.data.content).providers.work.baseURL).toBe('http://127.0.0.1:9999/v1');

    // 2. Fix native opencode.jsonc -> retry succeeds automatically, existing Yuri settings win!
    const fixedNative = `{
  "plugins": {
    "demo-keep": { "package": "@demo/keep@1.0.0", "enabled": true, "options": { "custom": false } },
    "demo-added": { "package": "@demo/added@1.0.0", "enabled": true },
    "demo-off": { "package": "@demo/off@1.0.0", "enabled": false }
  },
  "provider": {
    "work": { "baseURL": "http://127.0.0.1:1111/v1" },
    "extra": { "baseURL": "http://127.0.0.1:2222/v1" }
  },
  "agent": {
    "reviewer": { "description": "Old native reviewer" },
    "helper": { "description": "Migrated helper" }
  }
}
`;
    fs.writeFileSync(h.nativeJsoncPath, fixedNative, 'utf8');

    const afterFix = await h.call('GET', '/api/config/global/yuri');
    expect(afterFix.status).toBe(200);
    const merged = JSON.parse(afterFix.data.content);
    // Existing Yuri settings win
    expect(merged.providers.work.baseURL).toBe('http://127.0.0.1:9999/v1');
    expect(merged.plugins['demo-keep']).toMatchObject({ package: '@demo/keep@2.0.0', enabled: false, options: { custom: true } });
    expect(merged.agents.reviewer.description).toBe('Yuri reviewer wins');
    // Missing native settings migrated
    expect(merged.providers.extra.baseURL).toBe('http://127.0.0.1:2222/v1');
    expect(merged.plugins['demo-added']).toMatchObject({ package: '@demo/added@1.0.0', enabled: true });
    expect(merged.plugins['demo-off']).toMatchObject({ package: '@demo/off@1.0.0', enabled: false });
    expect(merged.agents.helper.description).toBe('Migrated helper');

    // 3. Delete a migrated plugin via /api/config/plugins/entry/:id -> never resurrects!
    const listed = await h.call('GET', '/api/config/plugins');
    const addedEntry = listed.data.entries.find((e: any) => e.spec === '@demo/added@1.0.0');
    expect(addedEntry).toBeDefined();
    expect((await h.call('DELETE', `/api/config/plugins/entry/${encodeURIComponent(addedEntry.id)}`)).status).toBe(200);

    // Simulate restart (re-run migration check against same yuriConfigDir & nativeConfigDir)
    const afterDelete = await h.call('GET', '/api/config/plugins');
    expect(afterDelete.data.entries.some((e: any) => e.spec === '@demo/added@1.0.0')).toBe(false);
    const yuriAfterDelete = JSON.parse((await h.call('GET', '/api/config/global/yuri')).data.content);
    expect(yuriAfterDelete.plugins['demo-added']).toBeUndefined();

    // Native file still untouched!
    expect(fs.readFileSync(h.nativeJsoncPath, 'utf8')).toBe(fixedNative);
  });

  it('activates migrated enabled local GUI plugins, skips disabled plugins, and refreshes pluginHost immediately on PUT /api/config/global/yuri', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-gui-src-')));
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const activePluginDir = path.join(tmpRoot, 'active-gui');
    const disabledPluginDir = path.join(tmpRoot, 'disabled-gui');
    fs.mkdirSync(activePluginDir, { recursive: true });
    fs.mkdirSync(disabledPluginDir, { recursive: true });
    fs.writeFileSync(path.join(activePluginDir, 'package.json'), JSON.stringify({ exports: { './gui-experimental': './gui.cjs' } }));
    fs.writeFileSync(path.join(activePluginDir, 'gui.cjs'), 'module.exports = "active-v1";');
    fs.writeFileSync(path.join(disabledPluginDir, 'package.json'), JSON.stringify({ exports: { './gui-experimental': './gui.cjs' } }));
    fs.writeFileSync(path.join(disabledPluginDir, 'gui.cjs'), 'module.exports = "disabled-v1";');

    const catalogPlugins = [
      { id: 'active-gui', source: { type: 'local', path: activePluginDir }, features: { server: true }, state: { status: 'active' } },
      { id: 'disabled-gui', source: { type: 'local', path: disabledPluginDir }, features: { server: true }, state: { status: 'active' } },
    ];
    const nativeJsonc = JSON.stringify({
      plugins: [
        { package: activePluginDir, options: { mode: 1 } },
        { package: disabledPluginDir, enabled: false, options: { mode: 2 } },
      ],
    });

    const h = await setupIntegratedGateway({ nativeJsonc, catalogPlugins });

    // Enabled plugin gets features.gui=true and serves bundle; disabled plugin does NOT!
    const inv1 = await h.call('GET', '/api/plugin');
    expect(inv1.status).toBe(200);
    const activeRow = inv1.data.data.find((r: any) => r.id === 'active-gui');
    const disabledRow = inv1.data.data.find((r: any) => r.id === 'disabled-gui');
    expect(activeRow.features.gui).toBe(true);
    expect(disabledRow.features.gui).toBeUndefined();

    expect((await h.call('GET', '/api/plugin/gui?id=active-gui')).data).toMatchObject({
      data: { code: 'module.exports = "active-v1";', options: { mode: 1 } },
    });
    expect((await h.call('GET', '/api/plugin/gui?id=disabled-gui')).data).toMatchObject({ degraded: true });

    // Edit via PUT /api/config/global/yuri: flip enabled flags & preserve comment!
    h.events.length = 0;
    const editedDoc = `{
  // edited by user in NSH
  "version": 1,
  "providers": {},
  "plugins": {
    "active-gui": { "localPath": ${JSON.stringify(activePluginDir)}, "enabled": false, "options": { "mode": 1 } },
    "disabled-gui": { "localPath": ${JSON.stringify(disabledPluginDir)}, "enabled": true, "options": { "mode": 9 } }
  }
}
`;
    const putRes = await h.call('PUT', '/api/config/global/yuri', { content: editedDoc });
    expect(putRes.status).toBe(200);
    expect(putRes.data).toMatchObject({ target: 'yuri', fileName: 'yuri.jsonc' });
    expect(h.events.some((ev) => ev.type === 'yuri:plugins-changed')).toBe(true);

    // pluginHost immediately reflects flipped state!
    const inv2 = await h.call('GET', '/api/plugin');
    expect(inv2.data.data.find((r: any) => r.id === 'active-gui').features.gui).toBeUndefined();
    expect(inv2.data.data.find((r: any) => r.id === 'disabled-gui').features.gui).toBe(true);
    expect((await h.call('GET', '/api/plugin/gui?id=disabled-gui')).data).toMatchObject({
      data: { code: 'module.exports = "disabled-v1";', options: { mode: 9 } },
    });
    expect((await h.call('GET', '/api/plugin/gui?id=active-gui')).data).toMatchObject({ degraded: true });

    // Native opencode.jsonc was NEVER written!
    expect(fs.readFileSync(h.nativeJsoncPath, 'utf8')).toBe(nativeJsonc);
  });

  it('switches GET/PUT /api/config/global/yuri and pluginHost seamlessly to Swarm config on sign-in without copying local secrets to sync partition or resurrecting local deletions', async () => {
    const nativeOriginal = `{
  "plugins": [
    "@demo/keep-for-swarm@1.0.0",
    { "package": "@demo/deleted-before-login@1.0.0", "enabled": true },
    { "package": "@demo/disabled-for-swarm@1.0.0", "enabled": false }
  ],
  "provider": {
    "work": {
      "baseURL": "http://127.0.0.1:3425/v1",
      "apiKey": "sk-never-sync-secret-999"
    }
  }
}
`;
    const h = await setupIntegratedGateway({ nativeJsonc: nativeOriginal });

    // Before sign-in: delete @demo/deleted-before-login@1.0.0 from local Yuri config
    const preList = await h.call('GET', '/api/config/plugins');
    const toDelete = preList.data.entries.find((e: any) => e.spec === '@demo/deleted-before-login@1.0.0');
    expect(toDelete).toBeDefined();
    expect((await h.call('DELETE', `/api/config/plugins/entry/${encodeURIComponent(toDelete.id)}`)).status).toBe(200);

    // Sign in to Swarm (wire swarmA with pluginHost just like swarm/features.ts!)
    const swarmA = createConfig(h.ctxA, {
      watchFile: false,
      pluginHost: h.pluginHost,
      nativeConfigLocations: () => ({ configDir: h.nativeConfigDir, customPath: null }),
    });
    const swarmB = createConfig(h.ctxB, { watchFile: false });
    cleanups.push(() => swarmA.close(), () => swarmB.close());

    h.configService.setSwarmConfig(swarmA);

    // GET /api/config/global/yuri uses Swarm config, includes migrated entries, excludes deleted item & raw secret!
    const swarmYuri = await h.call('GET', '/api/config/global/yuri');
    expect(swarmYuri.status).toBe(200);
    expect(swarmYuri.data.fileName).toBe('yuri.jsonc');
    expect(JSON.parse(swarmYuri.data.content).plugins).toContain('-@demo/disabled-for-swarm@1.0.0');
    expect(swarmYuri.data.content).not.toContain('sk-never-sync-secret-999');

    // Synced to peer B without secret and without resurrected plugin!
    expect(swarmB.getProvider('work')?.baseURL).toBe('http://127.0.0.1:3425/v1');
    expect(Object.values(swarmB.getSnapshot().config.plugins).some((p) => p.package === '@demo/keep-for-swarm@1.0.0')).toBe(true);
    expect(Object.values(swarmB.getSnapshot().config.plugins).some((p) => p.package === '@demo/disabled-for-swarm@1.0.0' && p.enabled === false)).toBe(true);
    expect(Object.values(swarmB.getSnapshot().config.plugins).some((p) => p.package === '@demo/deleted-before-login@1.0.0')).toBe(false);
    expect(fs.readFileSync(swarmB.configPath, 'utf8')).not.toContain('sk-never-sync-secret-999');

    // PUT /api/config/global/yuri in Swarm mode rejects raw secrets & syncs valid edits to peer B and pluginHost!
    const badPut = await h.call('PUT', '/api/config/global/yuri', {
      content: JSON.stringify({
        version: 1,
        providers: { work: { baseURL: 'http://127.0.0.1:3425/v1', apiKey: 'sk-blocked-raw' } },
        plugins: {},
      }),
    });
    expect(badPut.status).toBe(400);

    // Peer B adds a new plugin -> pluginHost on device A immediately sees it via /api/config/plugins!
    h.events.length = 0;
    await swarmB.patch({
      scope: 'shared',
      operationId: 'peer-b-add-plugin',
      changes: {
        plugins: {
          'peer-added': { package: '@demo/from-b@1.0.0', enabled: true },
        },
      },
    });
    expect(h.events.some((ev) => ev.type === 'yuri:plugins-changed')).toBe(true);
    const syncedPlugins = await h.call('GET', '/api/config/plugins');
    expect(syncedPlugins.data.entries.some((e: any) => e.spec === '@demo/from-b@1.0.0')).toBe(true);

    // Native opencode.jsonc remains byte-identical throughout!
    expect(fs.readFileSync(h.nativeJsoncPath, 'utf8')).toBe(nativeOriginal);

    // Sign out (setSwarmConfig(null)) switches GET/PUT /api/config/global/yuri and pluginHost back to local yuri.jsonc!
    h.configService.setSwarmConfig(null);
    const localAfterSignOut = await h.call('GET', '/api/config/plugins');
    expect(localAfterSignOut.data.entries.some((e: any) => e.spec === '@demo/from-b@1.0.0')).toBe(false);
    expect(localAfterSignOut.data.entries.some((e: any) => e.spec === '@demo/keep-for-swarm@1.0.0')).toBe(true);
  });

  it('migrates local permission, lsp, and experimental to local yuri.jsonc, keeps permission strictly local (never synced to Swarm), syncs native tool enabled state, and retries after write failure', async () => {
    const nativeOriginal = `{
  "permission": { "bash": "allow", "edit": "allow" },
  "lsp": { "typescript": { "disabled": false } },
  "experimental": { "batch_tool": true },
  "plugins": {
    "yuri.demo-tool": { "package": "yuri.demo-tool", "enabled": false }
  }
}
`;
    const h = await setupIntegratedGateway({ nativeJsonc: nativeOriginal });

    // Register a native plugin tool and confirm disabled plugin config keeps tools disabled after refresh.
    await h.pluginHost.register({
      manifest: { id: 'yuri.demo-tool', version: '1.0.0', name: 'Demo Tool', kind: 'yuri-native' },
      effect: h.pluginHost.effect,
      tools: [{ name: 'ping', description: 'ping', execute: () => Effect.succeed({ ok: true }) }],
    }).pipe(Effect.runPromise);
    h.pluginHost.refreshConfig?.('test.sync');
    expect(h.pluginHost.tools().some((t) => t.pluginId === 'yuri.demo-tool')).toBe(false);

    // 1. Local yuri.jsonc contains permission, lsp, experimental!
    const localRes = await h.call('GET', '/api/config/global/yuri');
    expect(localRes.status).toBe(200);
    const localDoc = JSON.parse(localRes.data.content);
    expect(localDoc.permission).toEqual({ bash: 'allow', edit: 'allow' });
    expect(localDoc.lsp).toEqual({ typescript: { disabled: false } });
    expect(localDoc.experimental).toEqual({ batch_tool: true });

    // 2. PUT /api/config/global/opencode compat route enables the plugin & writes ONLY yuri.jsonc (never opencode.jsonc!)
    const enabledDoc = JSON.stringify(
      {
        ...localDoc,
        plugins: {
          'yuri.demo-tool': { package: 'yuri.demo-tool', enabled: true },
        },
      },
      null,
      2,
    );
    const putCompat = await h.call('PUT', '/api/config/global/opencode', { content: enabledDoc });
    expect(putCompat.status).toBe(200);
    expect(putCompat.data).toMatchObject({ target: 'opencode', fileName: 'yuri.jsonc' });
    expect(h.pluginHost.tools().some((t) => t.pluginId === 'yuri.demo-tool')).toBe(true);
    expect(fs.readFileSync(h.nativeJsoncPath, 'utf8')).toBe(nativeOriginal);

    // 3. Sign in to Swarm: lsp & experimental migrate into shared preferences, but permission MUST NOT enter sync partition!
    const swarmA = createConfig(h.ctxA, {
      watchFile: false,
      pluginHost: h.pluginHost,
      nativeConfigLocations: () => ({ configDir: h.nativeConfigDir, customPath: null }),
    });
    const swarmB = createConfig(h.ctxB, { watchFile: false });
    cleanups.push(() => swarmA.close(), () => swarmB.close());

    h.configService.setSwarmConfig(swarmA);
    const swarmGet = await h.call('GET', '/api/config/global/yuri');
    expect(swarmGet.status).toBe(200);
    const swarmSnapB = swarmB.getSnapshot().config;
    expect(swarmSnapB.preferences.lsp).toEqual({ typescript: { disabled: false } });
    expect(swarmSnapB.preferences.experimental).toEqual({ batch_tool: true });
    expect((swarmSnapB as unknown as Record<string, unknown>).permission).toBeUndefined();
    expect(swarmSnapB.preferences.permission).toBeUndefined();
    expect(swarmSnapB.preferences.permissions).toBeUndefined();
    expect(fs.readFileSync(swarmB.configPath, 'utf8')).not.toContain('"permission"');

    // 4. Write failure is retryable (blocked target directory -> fails without marking completed -> unblocked retries cleanly)
    const retryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-mig-retry-')));
    cleanups.push(() => fs.rmSync(retryRoot, { recursive: true, force: true }));
    const retryNative = path.join(retryRoot, 'native');
    const retryYuriDir = path.join(retryRoot, 'yuri-config');
    fs.mkdirSync(retryNative, { recursive: true });
    fs.mkdirSync(path.join(retryYuriDir, 'yuri.jsonc'), { recursive: true }); // block target path with a directory
    fs.writeFileSync(path.join(retryNative, 'opencode.jsonc'), JSON.stringify({ plugins: ['@demo/retry-ok@1.0.0'] }));

    const { ensureLocalOpenCodeMigration } = await import('../../plugins/opencode-migration.ts');
    const firstAttempt = ensureLocalOpenCodeMigration({ configDir: retryNative, customPath: null }, retryYuriDir);
    expect(firstAttempt.status).toBe('failed');

    // Unblock target path and retry -> succeeds!
    fs.rmSync(path.join(retryYuriDir, 'yuri.jsonc'), { recursive: true, force: true });
    const secondAttempt = ensureLocalOpenCodeMigration({ configDir: retryNative, customPath: null }, retryYuriDir);
    expect(secondAttempt.status).toBe('completed');
    expect(secondAttempt.migrated).toBe(true);
    expect(fs.readFileSync(path.join(retryYuriDir, 'yuri.jsonc'), 'utf8')).toContain('@demo/retry-ok@1.0.0');
  });
});
