import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { GatewayConfigData } from '../../core/config.ts';
import { GatewayRouter } from '../../core/router.ts';
import type { Context } from '../swarm/contracts.ts';
import { createConfig } from '../swarm/config/index.ts';
import { createTestNetwork, createTestReplica, makeIdentity } from '../swarm/config/test-helpers.ts';
import { createConfigService } from './service.ts';
import { createSettingsStore } from './settings-store.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function setupHarness() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-cfg-bridge-')));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

  const home = path.join(root, 'home');
  const nativeConfigDir = path.join(home, '.config', 'opencode');
  const nativeAgentsDir = path.join(nativeConfigDir, 'agents');
  const nativeCommandsDir = path.join(nativeConfigDir, 'commands');
  const nativeSkillsDir = path.join(nativeConfigDir, 'skills');
  const externalAgentsSkillsDir = path.join(home, '.agents', 'skills');
  const projectDir = path.join(root, 'project-a');
  const projectOpenCodeDir = path.join(projectDir, '.opencode');
  const dataDirA = path.join(root, 'yuri-a');
  const dataDirB = path.join(root, 'yuri-b');

  for (const dir of [
    nativeAgentsDir,
    nativeCommandsDir,
    nativeSkillsDir,
    externalAgentsSkillsDir,
    projectOpenCodeDir,
    dataDirA,
    dataDirB,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Seed native OpenCode files that MUST remain byte-identical in Swarm mode!
  const nativeJsoncPath = path.join(nativeConfigDir, 'opencode.jsonc');
  const nativeJsoncOriginal = `{\n  // native opencode config\n  "providers": {\n    "native-prov": { "name": "Native Prov" }\n  },\n  "mcp": {\n    "native-mcp": { "type": "remote", "url": "https://native.mcp.example" }\n  }\n}\n`;
  fs.writeFileSync(nativeJsoncPath, nativeJsoncOriginal, 'utf8');

  const nativeAgentsMdPath = path.join(nativeConfigDir, 'AGENTS.md');
  const nativeAgentsMdOriginal = '# Native AGENTS.md\n';
  fs.writeFileSync(nativeAgentsMdPath, nativeAgentsMdOriginal, 'utf8');

  const nativeTuiPath = path.join(nativeConfigDir, 'tui.json');
  const nativeTuiOriginal = '{\n  "theme": "native-tui"\n}\n';
  fs.writeFileSync(nativeTuiPath, nativeTuiOriginal, 'utf8');

  const nativeAgentFile = path.join(nativeAgentsDir, 'native-agent.md');
  const nativeAgentOriginal = '---\ndescription: Native agent\n---\nNative body\n';
  fs.writeFileSync(nativeAgentFile, nativeAgentOriginal, 'utf8');

  const nativeCommandFile = path.join(nativeCommandsDir, 'native-cmd.md');
  const nativeCommandOriginal = '---\ndescription: Native cmd\n---\nRun native\n';
  fs.writeFileSync(nativeCommandFile, nativeCommandOriginal, 'utf8');

  const nativeSkillFile = path.join(externalAgentsSkillsDir, 'ext-skill', 'SKILL.md');
  fs.mkdirSync(path.dirname(nativeSkillFile), { recursive: true });
  const nativeSkillOriginal = '---\nname: ext-skill\ndescription: External skill\n---\nExternal instructions\n';
  fs.writeFileSync(nativeSkillFile, nativeSkillOriginal, 'utf8');

  const replica = createTestReplica();
  const ctxA: Context = { network: createTestNetwork(makeIdentity('dev-a')), replica, dataDir: dataDirA };
  const ctxB: Context = { network: createTestNetwork(makeIdentity('dev-b')), replica, dataDir: dataDirB };

  const swarmA = createConfig(ctxA, { watchFile: false });
  const swarmB = createConfig(ctxB, { watchFile: false });
  cleanups.push(() => swarmA.close(), () => swarmB.close());

  const gatewayConfig = {
    dataDir: dataDirA,
    settingsPath: path.join(dataDirA, 'settings.json'),
    runtime: 'test',
    opencodeMode: 'builtin',
    opencodePinnedVersion: '2.2.1',
    opencodeWorkspaceDir: dataDirA,
  } as unknown as GatewayConfigData;
  const settings = createSettingsStore(gatewayConfig);

  const runtimeCalls: Array<{ path: string; method: string }> = [];
  const configService = createConfigService({
    config: gatewayConfig,
    settings,
    homeDir: home,
    opencodeConfigDir: nativeConfigDir,
    runtimeRequest: async (reqPath, init) => {
      runtimeCalls.push({ path: reqPath, method: init?.method ?? 'GET' });
      if (reqPath.startsWith('/api/credential')) {
        return Response.json({ data: [] });
      }
      if (reqPath.startsWith('/api/provider')) {
        return Response.json({ data: [{ id: 'openai', name: 'OpenAI', integrationID: 'openai' }] });
      }
      if (reqPath.startsWith('/api/integration')) {
        return Response.json({ data: [{ id: 'openai', connections: [{ type: 'credential', method: 'oauth' }] }] });
      }
      if (reqPath.startsWith('/api/command')) {
        return Response.json({ data: [{ name: 'native-cmd', description: 'Native cmd' }] });
      }
      return Response.json({ data: [] });
    },
  });

  const router = new GatewayRouter();
  configService.register(router);

  const call = async (method: string, urlPath: string, body?: unknown) => {
    const res = await Effect.runPromise(
      router.handle(
        new Request(`http://gateway.test${urlPath}`, {
          method,
          ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, text, data: data as Record<string, any> };
  };

  const assertNativeUntouched = () => {
    expect(fs.readFileSync(nativeJsoncPath, 'utf8')).toBe(nativeJsoncOriginal);
    expect(fs.readFileSync(nativeAgentsMdPath, 'utf8')).toBe(nativeAgentsMdOriginal);
    expect(fs.readFileSync(nativeTuiPath, 'utf8')).toBe(nativeTuiOriginal);
    expect(fs.readFileSync(nativeAgentFile, 'utf8')).toBe(nativeAgentOriginal);
    expect(fs.readFileSync(nativeCommandFile, 'utf8')).toBe(nativeCommandOriginal);
    expect(fs.readFileSync(nativeSkillFile, 'utf8')).toBe(nativeSkillOriginal);
    expect(fs.readdirSync(nativeAgentsDir)).toEqual(['native-agent.md']);
    expect(fs.readdirSync(nativeCommandsDir)).toEqual(['native-cmd.md']);
    expect(fs.readdirSync(nativeSkillsDir)).toEqual([]);
    expect(fs.readdirSync(projectOpenCodeDir)).toEqual([]);
  };

  return {
    root,
    home,
    nativeConfigDir,
    nativeJsoncPath,
    nativeAgentsMdPath,
    nativeTuiPath,
    nativeAgentFile,
    projectDir,
    projectOpenCodeDir,
    dataDirA,
    swarmA,
    swarmB,
    settings,
    configService,
    runtimeCalls,
    call,
    assertNativeUntouched,
  };
}

describe('domains/config Swarm bridge via setSwarmConfig (zero native intrusion + read-only discovery)', () => {
  it('routes /api/config/global (opencode/agents/tui) and /api/behavior/agents-md through yuri.jsonc & Yuri private storage in Swarm mode', async () => {
    const h = setupHarness();
    h.configService.setSwarmConfig(h.swarmA);

    // 1. The catalog advertises Yuri once. Older clients can still call the legacy URL.
    const targetsRes = await h.call('GET', '/api/config/global');
    expect(targetsRes.status).toBe(200);
    expect(targetsRes.data.targets).toContainEqual({ target: 'yuri', fileName: 'yuri.jsonc' });
    expect(targetsRes.data.targets).not.toContainEqual(expect.objectContaining({ target: 'opencode' }));

    // 2. PUT /api/config/global/opencode commits through yuri.jsonc unified entry, preserves comments, syncs to B, rejects raw secrets.
    const badGlobal = await h.call('PUT', '/api/config/global/opencode', {
      content: '{\n  "version": 1,\n  "providers": { "work": { "baseURL": "http://127.0.0.1:3425", "apiKey": "sk-forbidden-raw" } }\n}\n',
    });
    expect(badGlobal.status).toBe(400);
    expect(badGlobal.text).not.toContain('sk-forbidden-raw');

    const yuriDoc = `{\n  // shared swarm comment\n  "version": 1,\n  "providers": {\n    "work": {\n      "baseURL": "http://127.0.0.1:3425",\n      "apiKey": { "secretRef": "provider/work" }\n    }\n  },\n  "plugins": {}\n}\n`;
    const putGlobal = await h.call('PUT', '/api/config/global/opencode', { content: yuriDoc });
    expect(putGlobal.status).toBe(200);
    expect(putGlobal.data.fileName).toBe('yuri.jsonc');

    expect(h.swarmB.getProvider('work')?.baseURL).toBe('http://127.0.0.1:3425');
    const getGlobal = await h.call('GET', '/api/config/global/opencode');
    expect(getGlobal.status).toBe(200);
    expect(getGlobal.data.fileName).toBe('yuri.jsonc');
    expect(getGlobal.data.content).toContain('// shared swarm comment');

    // 3. AGENTS.md via /api/config/global/agents and /api/behavior/agents-md: read-only fallback then shared sync!
    expect((await h.call('GET', '/api/behavior/agents-md')).data).toEqual({
      content: '# Native AGENTS.md\n',
      exists: true,
    });
    expect((await h.call('PUT', '/api/behavior/agents-md', { content: '# Shared Swarm Behavior\n' })).status).toBe(200);
    expect((await h.call('GET', '/api/behavior/agents-md')).data.content).toBe('# Shared Swarm Behavior\n');
    expect(h.swarmB.getSnapshot().config.preferences.agentsMd).toBe('# Shared Swarm Behavior\n');

    // 4. Non-shared explicit user edit to `tui` stays in Yuri private storage, never mutates native tui.json!
    expect((await h.call('GET', '/api/config/global/tui')).data.content).toContain('native-tui');
    expect((await h.call('PUT', '/api/config/global/tui', { content: '{\n  "theme": "yuri-tui"\n}\n' })).status).toBe(200);
    expect((await h.call('GET', '/api/config/global/tui')).data.content).toContain('yuri-tui');

    h.assertNativeUntouched();
  });

  it('routes providers custom/model/delete through yuri.jsonc & purpose-isolated secrets while preserving read-only source discovery', async () => {
    const h = setupHarness();
    h.configService.setSwarmConfig(h.swarmA);

    // 1. Create custom provider with API key -> secret goes to swarmConfig vault, NOT native runtime /api/credential or opencode.jsonc!
    const created = await h.call('POST', '/api/config/providers/custom', {
      providerId: 'custom-work',
      apiKey: 'sk-custom-work-secret-1',
      config: {
        name: 'Work Gateway',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: 'http://127.0.0.1:3425/v1' },
        models: { 'gpt-work': { name: 'GPT Work' } },
      },
    });
    expect(created.status).toBe(200);
    expect(created.data.providerId).toBe('custom-work');
    expect(h.runtimeCalls.some((c) => c.path.startsWith('/api/credential') && c.method === 'POST')).toBe(false);

    // Synced to peer node B without plaintext secret!
    expect(h.swarmB.getProvider('custom-work')?.baseURL).toBe('http://127.0.0.1:3425/v1');
    expect(h.swarmB.getProvider('custom-work')?.secretRef).toBe('provider/custom-work');
    expect(fs.readFileSync(h.swarmA.configPath, 'utf8')).not.toContain('sk-custom-work-secret-1');
    expect((await h.swarmA.resolveProviderSecret('custom-work'))?.value).toBe('sk-custom-work-secret-1');

    // 2. PUT /api/config/providers/model works for both custom provider and built-in provider without touching native opencode.jsonc!
    const modelRes1 = await h.call('PUT', '/api/config/providers/model', {
      providerId: 'custom-work',
      modelId: 'gpt-work',
      name: 'GPT Work Pro',
      tools: true,
      vision: true,
      inputModalities: ['text'],
      context: 128000,
      output: 16384,
    });
    expect(modelRes1.status).toBe(200);
    const workOptions = h.swarmB.getSnapshot().config.providers['custom-work']?.options as { models?: Record<string, { name?: string }> } | undefined;
    expect(workOptions?.models?.['gpt-work']?.name).toBe('GPT Work Pro');

    const modelRes2 = await h.call('PUT', '/api/config/providers/model', {
      providerId: 'openai',
      modelId: 'gpt-5',
      name: 'GPT-5 Custom',
      tools: true,
      vision: false,
      inputModalities: ['text'],
      context: 200000,
      output: null,
    });
    expect(modelRes2.status).toBe(200);
    const prefModels = h.swarmB.getSnapshot().config.preferences.providerModels as Record<string, Record<string, { name?: string }>> | undefined;
    expect(prefModels?.openai?.['gpt-5']?.name).toBe('GPT-5 Custom');

    // 3. GET /api/config/providers/sources preserves native + runtime read-only discovery AND includes Yuri yuri.jsonc provider!
    const sources = await h.call('GET', '/api/config/providers/sources');
    expect(sources.status).toBe(200);
    expect(sources.data['native-prov'].user.exists).toBe(true);
    expect(sources.data['openai'].auth.type).toBe('oauth');
    expect(sources.data['custom-work']).toMatchObject({
      auth: { exists: true, type: 'api' },
      user: { exists: true, path: h.swarmA.configPath },
      origin: 'config',
    });

    // 4. DELETE /api/provider/:id/auth?scope=all removes from swarmConfig without touching native opencode.jsonc!
    const delRes = await h.call('DELETE', '/api/provider/custom-work/auth?scope=all');
    expect(delRes.status).toBe(200);
    expect(delRes.data.removed).toBe(true);
    expect(h.swarmB.getProvider('custom-work')).toBeNull();
    expect(await h.swarmA.resolveProviderSecret('custom-work')).toBeNull();

    h.assertNativeUntouched();
  });

  it('routes agents, commands, mcp (with secretRef vault), and skills (create/update/install/files) through yuri.jsonc while keeping native & project dirs untouched', async () => {
    const h = setupHarness();
    h.configService.setSwarmConfig(h.swarmA);
    const dirQuery = `directory=${encodeURIComponent(h.projectDir)}`;

    // 1. Read-only discovery of native agent & command still works!
    expect((await h.call('GET', '/api/config/agents/native-agent/config')).data.config).toMatchObject({
      description: 'Native agent',
      system: 'Native body',
    });
    expect((await h.call('GET', '/api/config/commands/native-cmd/config')).data.config).toMatchObject({
      description: 'Native cmd',
      template: 'Run native',
    });

    // 2. Creating project-scoped agent & patching native agent write ONLY to yuri.jsonc, NEVER native or project/.opencode!
    expect(
      (await h.call('POST', `/api/config/agents/reviewer?${dirQuery}`, {
        scope: 'project',
        native: { description: 'Project reviewer', model: 'openai/gpt-5', system: 'Review carefully' },
      })).status,
    ).toBe(200);
    expect((await h.call('GET', `/api/config/agents/reviewer/config?${dirQuery}`)).data.config).toMatchObject({
      description: 'Project reviewer',
      model: 'openai/gpt-5',
      system: 'Review carefully',
    });
    expect(
      (await h.call('PATCH', '/api/config/agents/native-agent', {
        native: { model: 'openai/gpt-5' },
      })).status,
    ).toBe(200);
    expect((await h.call('GET', '/api/config/agents/native-agent/config')).data.config).toMatchObject({
      description: 'Native agent',
      model: 'openai/gpt-5',
    });
    expect(h.swarmB.getSnapshot().config.agents['native-agent']).toMatchObject({ model: 'openai/gpt-5' });

    // Deleting a native-only command refuses without touching native file!
    expect((await h.call('DELETE', '/api/config/commands/native-cmd')).status).toBe(403);

    // 3. MCP: read-only native MCP stays listed; new MCP stores secrets in vault as secretRef and masks on read!
    expect(
      (await h.call('POST', '/api/config/mcp/swarm-mcp', {
        scope: 'user',
        type: 'remote',
        url: 'https://swarm.mcp.example',
        headers: { Authorization: 'Bearer mcp-secret-token-77' },
        environment: { API_TOKEN: 'sk-mcp-env-secret' },
      })).status,
    ).toBe(200);
    const yuriText = fs.readFileSync(h.swarmA.configPath, 'utf8');
    expect(yuriText).not.toContain('mcp-secret-token-77');
    expect(yuriText).not.toContain('sk-mcp-env-secret');

    const mcpList = await h.call('GET', '/api/config/mcp');
    expect(mcpList.status).toBe(200);
    expect((mcpList.data as unknown as Array<{ name: string }>).map((m) => m.name).sort()).toEqual(['native-mcp', 'swarm-mcp']);
    const mcpDetail = await h.call('GET', '/api/config/mcp/swarm-mcp');
    expect(mcpDetail.data.headers).toEqual({ Authorization: '••••••••' });
    expect(mcpDetail.data.environment).toEqual({ API_TOKEN: '••••••••' });

    // Patching MCP with MASK preserves secretRef without error!
    expect(
      (await h.call('PATCH', '/api/config/mcp/swarm-mcp', {
        url: 'https://swarm.mcp.example/v2',
        headers: { Authorization: '••••••••' },
      })).status,
    ).toBe(200);
    expect((h.swarmB.getSnapshot().config.mcp['swarm-mcp'] as { url?: string } | undefined)?.url).toBe('https://swarm.mcp.example/v2');

    // 4. Skills: read-only discovery preserves ~/.agents/skills/ext-skill; create/update/file write/install stay in Yuri space!
    const skillsBefore = await h.call('GET', '/api/config/skills');
    expect((skillsBefore.data.skills as Array<{ name: string }>).map((s) => s.name)).toContain('ext-skill');

    expect(
      (await h.call('POST', `/api/config/skills/swarm-skill?${dirQuery}`, {
        scope: 'project',
        description: 'Shared skill',
        instructions: 'Follow shared workflow',
        supportingFiles: [{ path: 'references/guide.md', content: '# Guide\n' }],
      })).status,
    ).toBe(200);
    expect((await h.call('GET', `/api/config/skills/swarm-skill?${dirQuery}`)).data.config).toMatchObject({
      description: 'Shared skill',
      instructions: 'Follow shared workflow',
    });
    expect((await h.call('GET', `/api/config/skills/swarm-skill/files/references/guide.md?${dirQuery}`)).data.content).toBe('# Guide\n');

    expect(
      (await h.call('PUT', `/api/config/skills/swarm-skill/files/references/extra.md?${dirQuery}`, {
        content: '# Extra\n',
      })).status,
    ).toBe(200);
    expect((await h.call('GET', `/api/config/skills/swarm-skill/files/references/extra.md?${dirQuery}`)).data.content).toBe('# Extra\n');

    // Install from local catalog scans read-only and saves into Yuri space, NOT native ~/.config/opencode/skills!
    const catalogSrc = path.join(h.root, 'skill-catalog-src');
    fs.mkdirSync(path.join(catalogSrc, 'skills', 'imported-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(catalogSrc, 'skills', 'imported-skill', 'SKILL.md'),
      '---\nname: imported-skill\ndescription: Imported\n---\nImported body\n',
      'utf8',
    );
    const installRes = await h.call('POST', '/api/config/skills/install', {
      source: catalogSrc,
      scope: 'user',
      names: ['imported-skill'],
    });
    expect(installRes.status).toBe(200);
    expect(installRes.data.installed).toEqual(['imported-skill']);
    expect(h.swarmB.getSnapshot().config.skills['imported-skill']).toMatchObject({
      description: 'Imported',
      instructions: 'Imported body\n',
    });

    // Deleting a native-only skill refuses without deleting ~/.agents/skills/ext-skill!
    expect((await h.call('DELETE', '/api/config/skills/ext-skill')).status).toBe(403);

    h.assertNativeUntouched();
  });

  it('syncs shared preferences in /api/config/settings while keeping local non-shared items in settings.json, and restores non-swarm mode on setSwarmConfig(null)', async () => {
    const h = setupHarness();
    h.configService.setSwarmConfig(h.swarmA);

    const putSettings = await h.call('PUT', '/api/config/settings', {
      themeId: 'swarm-dark',
      defaultModel: 'openai/gpt-5',
      opencodeBinary: '/usr/local/bin/opencode',
      summaryCustomAPIToken: 'sk-local-summary-secret',
    });
    expect(putSettings.status).toBe(200);
    expect(h.swarmB.getSnapshot().config.preferences).toMatchObject({
      themeId: 'swarm-dark',
      defaultModel: 'openai/gpt-5',
    });
    // Local binary path & secret token stay in settings.json, NEVER in shared yuri.jsonc!
    expect(h.swarmB.getSnapshot().config.preferences.opencodeBinary).toBeUndefined();
    expect(h.swarmB.getSnapshot().config.preferences.summaryCustomAPIToken).toBeUndefined();
    expect(fs.readFileSync(h.swarmA.configPath, 'utf8')).not.toContain('sk-local-summary-secret');
    expect((await h.settings.read()).opencodeBinary).toBe('/usr/local/bin/opencode');

    // Synced preference change from device B appears in GET /api/config/settings on device A!
    await h.swarmB.patch({
      scope: 'shared',
      operationId: 'b-pref',
      changes: { preferences: { uiLanguage: 'ja' } },
    });
    expect((await h.call('GET', '/api/config/settings')).data.uiLanguage).toBe('ja');

    h.assertNativeUntouched();

    // Disconnecting swarm via setSwarmConfig(null) restores non-swarm native editing!
    h.configService.setSwarmConfig(null);
    expect((await h.call('PUT', '/api/behavior/agents-md', { content: '# Local Non-Swarm Edit\n' })).status).toBe(200);
    expect(fs.readFileSync(h.nativeAgentsMdPath, 'utf8')).toBe('# Local Non-Swarm Edit\n');
  });
});
