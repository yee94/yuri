import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Context, Identity } from '../contracts.ts';
import { createPluginConfigStore } from '../../../plugins/plugin-config.ts';
import {
  cleanupLegacyOpenCodeSkills,
  createCustomizationSkillInstaller,
  installYuriPrivateSkills,
  YURI_GUI_SKILL_ID,
  YURI_SKILL_ID,
  yuriPrivateSkillsRoot,
} from '../../gui-customization/session-skill.ts';
import { createConfig } from './index.ts';
import { createTestNetwork, createTestReplica } from './test-helpers.ts';

function makeIdentity(deviceId: string): Identity {
  return {
    issuerId: 'issuer-test',
    accountId: 'acc-1',
    networkId: 'net-1',
    appId: 'yuri',
    deviceId,
    instanceId: `inst-${deviceId}`,
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function mkDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Y4 native client isolation (S07), read-only preview/import, and private Yuri skills', () => {
  it('keeps native opencode.jsonc, plugins, and skills byte-identical when Yuri syncs shared changes (S07)', async () => {
    const root = mkDir('yuri-s07-');
    const nativeConfigDir = path.join(root, 'native-opencode');
    const nativePluginsDir = path.join(nativeConfigDir, 'plugins');
    const nativeSkillsDir = path.join(nativeConfigDir, 'skills');
    fs.mkdirSync(nativePluginsDir, { recursive: true });
    fs.mkdirSync(nativeSkillsDir, { recursive: true });

    const nativeConfigPath = path.join(nativeConfigDir, 'opencode.jsonc');
    const nativeOriginal = `{\n  // native user comment\n  "plugins": ["@native/only@1.0.0"],\n  "provider": {\n    "native-ai": {\n      "baseURL": "https://api.native.example/v1",\n      "apiKey": "sk-native-inline-secret"\n    }\n  }\n}\n`;
    fs.writeFileSync(nativeConfigPath, nativeOriginal, 'utf8');
    fs.writeFileSync(path.join(nativePluginsDir, 'local.js'), 'export default 1;\n', 'utf8');

    const replica = createTestReplica();
    const yuriDirA = path.join(root, 'yuri-a');
    const yuriDirB = path.join(root, 'yuri-b');
    const ctxA: Context = { network: createTestNetwork(makeIdentity('dev-a')), replica, dataDir: yuriDirA };
    const ctxB: Context = { network: createTestNetwork(makeIdentity('dev-b')), replica, dataDir: yuriDirB };

    const cfgA = createConfig(ctxA, {
      watchFile: false,
      nativeConfigLocations: () => ({ configDir: nativeConfigDir, customPath: null }),
    });
    const cfgB = createConfig(ctxB, { watchFile: false });
    cleanups.push(() => cfgA.close(), () => cfgB.close());

    // Device B modifies shared plugin, provider, and skill.
    await cfgB.patch({
      scope: 'shared',
      operationId: 'b-s07',
      changes: {
        providers: { work: { baseURL: 'http://127.0.0.1:3425', apiKey: { secretRef: 'provider/work' } } },
        plugins: { 'shared-tool': { package: '@example/shared-tool@1.2.0', enabled: true } },
        skills: { 'team-skill': { description: 'Shared team skill', enabled: true } },
      },
    });

    // Approved Yuri instance A reflects all shared changes.
    expect(cfgA.getProvider('work')?.baseURL).toBe('http://127.0.0.1:3425');
    expect(cfgA.getSnapshot().config.plugins['shared-tool']).toMatchObject({
      package: '@example/shared-tool@1.2.0',
      enabled: true,
    });
    expect(cfgA.getSnapshot().config.skills['team-skill']).toMatchObject({ enabled: true });

    // Isolated pluginConfigStore writes only to Yuri private workspace, NEVER native opencode.jsonc!
    const yuriPluginStore = createPluginConfigStore(() => ({
      configDir: nativeConfigDir,
      customPath: null,
      yuriWorkspaceDir: path.join(yuriDirA, 'yuri-plugins'),
      isolateNative: true,
    }));
    yuriPluginStore.createEntry({ spec: '@example/yuri-only@1.0.0', scope: 'user' }, null);
    yuriPluginStore.writeFile({ fileName: 'yuri-local.js', content: 'export default 2;', scope: 'user' }, null);

    expect(fs.existsSync(path.join(yuriDirA, 'yuri-plugins', 'yuri.jsonc'))).toBe(true);
    expect(fs.existsSync(path.join(yuriDirA, 'yuri-plugins', 'plugins', 'yuri-local.js'))).toBe(true);

    // Native OpenCode files are completely untouched (byte-identical) and contain zero Yuri plugins/skills!
    expect(fs.readFileSync(nativeConfigPath, 'utf8')).toBe(nativeOriginal);
    expect(fs.readdirSync(nativePluginsDir)).toEqual(['local.js']);
    expect(fs.readdirSync(nativeSkillsDir)).toEqual([]);
  });

  it('previews native opencode.jsonc read-only, strips inline secrets, resolves relative paths, deduplicates, and imports one-shot without writing back', async () => {
    const root = mkDir('yuri-import-');
    const nativeConfigDir = path.join(root, 'native-opencode');
    fs.mkdirSync(nativeConfigDir, { recursive: true });
    const nativeConfigPath = path.join(nativeConfigDir, 'opencode.jsonc');
    const nativeContent = `{\n  // keep native comment\n  "plugins": [\n    "@example/existing@1.0.0",\n    { "package": "./local-plugin", "options": { "token": "sk-strip-me", "lang": "zh" } }\n  ],\n  "provider": {\n    "work": {\n      "baseURL": "http://127.0.0.1:3425",\n      "apiKey": "sk-raw-native-secret"\n    }\n  }\n}\n`;
    fs.writeFileSync(nativeConfigPath, nativeContent, 'utf8');

    const ctx: Context = {
      network: createTestNetwork(makeIdentity('dev-a')),
      replica: createTestReplica(),
      dataDir: path.join(root, 'yuri'),
    };
    const cfg = createConfig(ctx, {
      watchFile: false,
      nativeConfigLocations: () => ({ configDir: nativeConfigDir, customPath: null }),
    });
    cleanups.push(() => cfg.close());

    // Pre-populate one existing plugin to verify deduplication.
    await cfg.patch({
      scope: 'shared',
      operationId: 'pre-existing',
      changes: {
        plugins: { existing: { package: '@example/existing@1.0.0', enabled: true } },
      },
    });

    const preview = cfg.previewNativeImport(null);
    expect(preview.readonly).toBe(true);
    expect(preview.sourceFiles).toContain(nativeConfigPath);

    // Inline secrets MUST be stripped from preview values and flagged!
    const previewJson = JSON.stringify(preview);
    expect(previewJson).not.toContain('sk-raw-native-secret');
    expect(previewJson).not.toContain('sk-strip-me');

    const workItem = preview.items.find((i) => i.kind === 'provider' && i.id.endsWith(':work'));
    expect(workItem).toBeDefined();
    expect(workItem?.strippedSecretFields).toContain('apiKey');
    expect(workItem?.value).toMatchObject({
      baseURL: 'http://127.0.0.1:3425',
      apiKey: { secretRef: 'provider/work' },
    });

    const localPluginItem = preview.items.find((i) => i.kind === 'plugin' && !i.duplicateOf);
    expect(localPluginItem).toBeDefined();
    expect(localPluginItem?.strippedSecretFields).toContain('options.token');
    expect(localPluginItem?.value.localPath).toBe(path.join(nativeConfigDir, 'local-plugin'));

    const dupItem = preview.items.find((i) => i.kind === 'plugin' && i.duplicateOf === 'existing');
    expect(dupItem).toBeDefined();

    // Apply one-shot import for selected provider + non-duplicate plugin.
    const imported = await cfg.applyNativeImport({
      itemIds: [workItem!.id, localPluginItem!.id],
      operationId: 'import-once',
    });
    expect(imported.ok).toBe(true);
    expect(cfg.getProvider('work')?.baseURL).toBe('http://127.0.0.1:3425');
    expect(cfg.getProvider('work')?.secretRef).toBe('provider/work');

    // Native opencode.jsonc and its comments remain untouched!
    expect(fs.readFileSync(nativeConfigPath, 'utf8')).toBe(nativeContent);
  });

  it('stages both operations and GUI skills in Yuri private runtime dir so bound sessions work without global OpenCode skills, and safely cleans only unmodified legacy skills with backup', async () => {
    const root = mkDir('yuri-skills-iso-');
    const yuriDataDir = path.join(root, 'yuri-data');
    const nativeSkillsRoot = path.join(root, 'native-opencode', 'skills');
    const backupDir = path.join(root, 'backups');

    // Install into Yuri private skills dir (matching server.ts: <dataDir>/runtime/opencode/skills)
    await installYuriPrivateSkills(yuriDataDir);
    const privateRoot = yuriPrivateSkillsRoot(yuriDataDir);
    expect(privateRoot).toBe(path.join(yuriDataDir, 'runtime', 'opencode', 'skills'));
    expect(fs.existsSync(path.join(privateRoot, YURI_SKILL_ID, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(privateRoot, YURI_GUI_SKILL_ID, 'SKILL.md'))).toBe(true);
    // Native global OpenCode skills directory was never created or written!
    expect(fs.existsSync(nativeSkillsRoot)).toBe(false);

    // Bound session resolves BOTH operations & GUI skills from Yuri private staged paths even when global skills are absent!
    const installer = createCustomizationSkillInstaller({ yuriDataDir });
    const resolved = await installer.resolve({ sessionID: 'ses_isolated' });
    expect(resolved.file).toContain(yuriDataDir);
    expect(fs.existsSync(resolved.file!)).toBe(true);
    expect(resolved.guiFile).toContain(yuriDataDir);
    expect(fs.existsSync(resolved.guiFile!)).toBe(true);
    expect(fs.readFileSync(resolved.guiFile!, 'utf8')).toContain(`name: ${YURI_GUI_SKILL_ID}`);
    expect(resolved.privateSkillsRoot).toBe(privateRoot);

    const instructions = new Map<string, string>();
    await installer.injectSessionInstructions(
      {
        session: {
          get: async () => null,
          instructions: {
            entry: {
              put: async ({ sessionID, key, value }) => {
                instructions.set(`${sessionID}:${key}`, value);
              },
            },
          },
        },
      },
      'ses_isolated',
    );
    const entry = instructions.get('ses_isolated:yuri.customization')!;
    expect(entry).toContain(`skill({"id":"${YURI_SKILL_ID}"})`);
    expect(entry).toContain(`skill({"id":"${YURI_GUI_SKILL_ID}"})`);
    expect(entry).toContain(privateRoot);
    expect(entry).not.toContain('SKILL.md');
    expect(fs.existsSync(nativeSkillsRoot)).toBe(false);

    // Test safe legacy cleanup:
    // 1. Unmodified Yuri-managed dir -> backed up & removed.
    // 2. User-modified Yuri-managed dir -> preserved!
    // 3. User-owned dir without marker -> preserved!
    const { installYuriOpenCodeSkill } = await import('../../gui-customization/session-skill.ts');
    await installYuriOpenCodeSkill(nativeSkillsRoot);
    // Modify one file inside `change-yuri` to simulate a user edit.
    const modifiedGuiSkill = path.join(nativeSkillsRoot, YURI_GUI_SKILL_ID, 'SKILL.md');
    fs.appendFileSync(modifiedGuiSkill, '\n<!-- user custom note -->\n', 'utf8');
    // Add a user-owned legacy directory without .yuri-managed marker.
    const userOwnedDir = path.join(nativeSkillsRoot, 'yuri-customization');
    fs.mkdirSync(userOwnedDir, { recursive: true });
    fs.writeFileSync(path.join(userOwnedDir, 'SKILL.md'), '# My custom skill\n', 'utf8');

    const cleanup = await cleanupLegacyOpenCodeSkills(nativeSkillsRoot, backupDir);
    // Unmodified `yuri` skill was backed up and removed.
    expect(cleanup.removed).toContain(YURI_SKILL_ID);
    expect(fs.existsSync(path.join(nativeSkillsRoot, YURI_SKILL_ID))).toBe(false);
    expect(fs.existsSync(path.join(backupDir, YURI_SKILL_ID, 'SKILL.md'))).toBe(true);
    // User-modified `change-yuri` and user-owned `yuri-customization` were preserved!
    expect(cleanup.preserved.map((p) => p.id)).toContain(YURI_GUI_SKILL_ID);
    expect(cleanup.preserved.map((p) => p.id)).toContain('yuri-customization');
    expect(fs.existsSync(modifiedGuiSkill)).toBe(true);
    expect(fs.readFileSync(path.join(userOwnedDir, 'SKILL.md'), 'utf8')).toBe('# My custom skill\n');
  });
});
