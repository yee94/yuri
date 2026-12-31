import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGatewayConfig } from './config.ts';
import { runLegacyMigration } from './legacy-migration.ts';
import { openSqliteDb } from './sqlite.ts';
import { startGatewayServer } from '../server.ts';
import { createLocalOpenCodeCatalog, createOpenCodeHistoryReader } from '../runtime/drivers/opencode-local-state.ts';

const tempDirs: string[] = [];

function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function seedLegacySources(root: string) {
  const yuriConfigDir = path.join(root, 'legacy-config-yuri');
  const electronAppDataDir = path.join(root, 'legacy-electron-appdata');
  const opencodeDataDir = path.join(root, 'legacy-opencode-data');
  const opencodeConfigDir = path.join(root, 'legacy-opencode-config');
  const opencodeCacheDir = path.join(root, 'legacy-opencode-cache');
  const projectDir = path.join(root, 'workspace-yuri');

  for (const dir of [
    yuriConfigDir,
    electronAppDataDir,
    opencodeDataDir,
    opencodeConfigDir,
    opencodeCacheDir,
    projectDir,
    path.join(yuriConfigDir, 'projects'),
    path.join(yuriConfigDir, 'speech'),
    path.join(yuriConfigDir, 'channels'),
    path.join(yuriConfigDir, 'weixin'),
    path.join(opencodeConfigDir, 'agents'),
    path.join(opencodeConfigDir, 'commands'),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const projectId = `path_${Buffer.from(projectDir, 'utf8').toString('base64url')}`;
  const deadTmpProject = path.join(os.tmpdir(), 'definitely-deleted-test-fixture-xyz');

  // 1. Legacy Electron settings.json (with sensitive prod relay keys + dead temp project)
  fs.writeFileSync(
    path.join(yuriConfigDir, 'settings.json'),
    JSON.stringify({
      projects: [
        { id: projectId, path: projectDir, label: 'yuri' },
        { id: 'dead_tmp', path: deadTmpProject, label: 'dead-tmp' },
      ],
      activeProjectId: projectId,
      lastDirectory: projectDir,
      sidebarBrandName: 'Yuri Pro',
      sidebarView: 'tasks',
      defaultModel: 'openai/gpt-6-astra',
      defaultVariant: 'high',
      privateRelay: { enabled: true, url: 'wss://relay.example.invalid' },
      relayHostId: 'prod-host-id',
      relayHostToken: 'super-secret-prod-token',
      desktopLanAccessEnabled: true,
    }),
  );
  fs.writeFileSync(path.join(yuriConfigDir, 'channels', 'wecom.json'), JSON.stringify({ secret: 'live-bot' }));
  fs.writeFileSync(path.join(yuriConfigDir, 'weixin', 'state.json'), JSON.stringify({ token: 'live-wx' }));
  fs.writeFileSync(path.join(yuriConfigDir, 'ui-passkeys.json'), JSON.stringify([{ id: 'pk1' }]));
  fs.writeFileSync(path.join(yuriConfigDir, 'magic-prompts.json'), JSON.stringify({ prompts: [{ id: 'm1', name: 'Test' }] }));
  fs.writeFileSync(
    path.join(yuriConfigDir, 'speech', 'settings.json'),
    JSON.stringify({
      apiKey: 'fixture-volc-key',
      voiceProvider: 'volcengine',
      showMessageTTSButtons: true,
      sttProvider: 'volcengine',
      dictationEnabled: true,
    }),
  );
  fs.writeFileSync(
    path.join(yuriConfigDir, 'speech', 'volcengine.json'),
    JSON.stringify({ apiKey: 'fixture-volc-key' }),
  );

  // 2. Legacy scheduled task JSON
  fs.writeFileSync(
    path.join(yuriConfigDir, 'projects', `${projectId}.json`),
    JSON.stringify({
      version: 1,
      scheduledTasks: [
        {
          id: 'task_daily_1',
          name: 'Daily Review',
          enabled: true,
          schedule: { kind: 'daily', times: ['20:00'], timezone: 'Asia/Shanghai' },
          execution: { prompt: 'Check open issues', providerID: 'openai', modelID: 'gpt-6-astra' },
          state: { createdAt: 1700000000000, updatedAt: 1700000000000, nextRunAt: 1800000000000 },
        },
      ],
    }),
  );

  // 3. Legacy assistants.sqlite
  const assistantsDb = await openSqliteDb(path.join(yuriConfigDir, 'assistants.sqlite'));
  assistantsDb.exec(`
    CREATE TABLE assistant_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE assistant_v2 (
      assistant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, enabled INTEGER NOT NULL,
      name TEXT NOT NULL, default_prompt TEXT NOT NULL, workspace_path TEXT,
      provider_id TEXT NOT NULL, model_id TEXT NOT NULL, agent TEXT, variant TEXT,
      mode TEXT NOT NULL DEFAULT 'continuous', current_session_id TEXT,
      session_generation INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, tombstone_at INTEGER, avatar_seed TEXT, pinned_at INTEGER
    );
  `);
  assistantsDb.prepare('INSERT INTO assistant_meta(key, value) VALUES (?, ?)').run('revision', '3');
  assistantsDb
    .prepare(
      `INSERT INTO assistant_v2 (
        assistant_id, revision, enabled, name, default_prompt, provider_id, model_id,
        mode, session_generation, created_at, updated_at
      ) VALUES (?, 1, 1, ?, '', 'openai', 'gpt-6-astra', 'continuous', 0, 1700000000000, 1700000000000)`,
    )
    .run('asst_migrated_1', 'Yuri Assistant');
  assistantsDb.close();

  // 3b. Legacy session-unread.sqlite with high revisions and unread_meta watermark
  const unreadDb = await openSqliteDb(path.join(yuriConfigDir, 'session-unread.sqlite'));
  unreadDb.exec(`
    CREATE TABLE unread_meta (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL);
    INSERT INTO unread_meta VALUES (1, 1200);
    CREATE TABLE session_unread (
      id TEXT PRIMARY KEY, directory TEXT NOT NULL DEFAULT '',
      unreadCount INTEGER NOT NULL DEFAULT 0, hasError INTEGER NOT NULL DEFAULT 0,
      manual INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
      terminal INTEGER NOT NULL DEFAULT 0, eventAt INTEGER NOT NULL DEFAULT 0,
      sequence INTEGER NOT NULL DEFAULT 0
    );
  `);
  unreadDb
    .prepare(
      `INSERT INTO session_unread (id, directory, unreadCount, hasError, manual, revision, terminal, eventAt, sequence)
       VALUES (?, ?, ?, 0, 0, ?, 1, ?, 12)`,
    )
    .run('ses_active_recent', projectDir, 2, 1150, Date.now() - 1000);
  unreadDb.close();

  // 4. Legacy Electron session-index.sqlite with historical baseline, pin, and explicit settle override
  const now = Date.now();
  const twoDaysAgo = now - 2 * 24 * 60 * 60 * 1000;
  const tenDaysAgo = now - 10 * 24 * 60 * 60 * 1000;
  const electronRk = crypto.createHash('sha256').update('http://127.0.0.1:49374').digest('hex');

  const idxDb = await openSqliteDb(path.join(electronAppDataDir, 'session-index.sqlite'));
  idxDb.exec(`
    CREATE TABLE session_summary (
      runtime_key TEXT NOT NULL, directory TEXT NOT NULL, session_id TEXT NOT NULL,
      title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      activity_updated_at INTEGER NOT NULL, archived_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (runtime_key, directory, session_id)
    );
    CREATE TABLE session_settle_baseline (runtime_key TEXT PRIMARY KEY, baseline_at INTEGER NOT NULL);
    CREATE TABLE session_pin (runtime_key TEXT NOT NULL, session_id TEXT NOT NULL, pinned_at INTEGER NOT NULL, PRIMARY KEY (runtime_key, session_id));
    CREATE TABLE session_settle (runtime_key TEXT NOT NULL, session_id TEXT NOT NULL, override TEXT NOT NULL, settled_at INTEGER NOT NULL, PRIMARY KEY (runtime_key, session_id));
  `);
  idxDb.prepare('INSERT INTO session_settle_baseline(runtime_key, baseline_at) VALUES (?, ?)').run(electronRk, tenDaysAgo);
  idxDb
    .prepare('INSERT INTO session_summary(runtime_key, directory, session_id, title, created_at, updated_at, activity_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(electronRk, projectDir, 'ses_active_recent', 'Active Task', twoDaysAgo, twoDaysAgo, twoDaysAgo);
  idxDb
    .prepare('INSERT INTO session_summary(runtime_key, directory, session_id, title, created_at, updated_at, activity_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(electronRk, projectDir, 'ses_settled_explicit', 'Settled Task', twoDaysAgo, twoDaysAgo, twoDaysAgo);
  idxDb.prepare('INSERT INTO session_pin(runtime_key, session_id, pinned_at) VALUES (?, ?, ?)').run(electronRk, 'ses_active_recent', twoDaysAgo);
  idxDb
    .prepare('INSERT INTO session_settle(runtime_key, session_id, override, settled_at) VALUES (?, ?, ?, ?)')
    .run(electronRk, 'ses_settled_explicit', 'settled', twoDaysAgo + 1000);
  idxDb.close();

  // 4b. Legacy Electron content-search.sqlite with an active runtime + an older runtime + an expired 45-day session
  const csDb = await openSqliteDb(path.join(electronAppDataDir, 'content-search.sqlite'));
  csDb.exec(`
    CREATE TABLE search_session(runtime TEXT, id TEXT, directory TEXT, title TEXT, updated REAL, since REAL, indexed_at REAL, PRIMARY KEY(runtime,id));
    CREATE TABLE search_message(id INTEGER PRIMARY KEY, runtime TEXT, session TEXT, message TEXT, role TEXT, created REAL, body TEXT, UNIQUE(runtime,session,message));
    CREATE TABLE search_coverage(runtime TEXT PRIMARY KEY, started_at REAL NOT NULL, completed_at REAL, since REAL, verified_at REAL);
    CREATE TABLE search_dirty(runtime TEXT, id TEXT, revision INTEGER NOT NULL, PRIMARY KEY(runtime,id));
  `);
  const staleElectronRk = crypto.createHash('sha256').update('http://127.0.0.1:49001').digest('hex');
  const fortyFiveDaysAgo = Date.now() - 45 * 24 * 60 * 60 * 1000;
  csDb
    .prepare('INSERT INTO search_session(runtime, id, directory, title, updated, since, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(electronRk, 'ses_active_recent', projectDir, 'Active Task', twoDaysAgo, twoDaysAgo - 1000, twoDaysAgo);
  csDb
    .prepare('INSERT INTO search_session(runtime, id, directory, title, updated, since, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(electronRk, 'ses_expired_old', projectDir, 'Expired Task', fortyFiveDaysAgo, fortyFiveDaysAgo, fortyFiveDaysAgo);
  csDb
    .prepare('INSERT INTO search_session(runtime, id, directory, title, updated, since, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(staleElectronRk, 'ses_stale_rt', projectDir, 'Stale Runtime Task', fortyFiveDaysAgo, fortyFiveDaysAgo, fortyFiveDaysAgo);
  csDb
    .prepare('INSERT INTO search_message(runtime, session, message, role, created, body) VALUES (?, ?, ?, ?, ?, ?)')
    .run(electronRk, 'ses_active_recent', 'msg_a1', 'assistant', twoDaysAgo + 1000, 'Migrated answer from OpenCode 2 referencing vps-gateway-probe tunnel');
  csDb
    .prepare('INSERT INTO search_message(runtime, session, message, role, created, body) VALUES (?, ?, ?, ?, ?, ?)')
    .run(electronRk, 'ses_expired_old', 'msg_old', 'assistant', fortyFiveDaysAgo, 'Old vps-gateway-probe should be outside 30d window');
  csDb
    .prepare('INSERT INTO search_coverage(runtime, started_at, completed_at, since, verified_at) VALUES (?, ?, ?, ?, ?)')
    .run(electronRk, twoDaysAgo - 5000, twoDaysAgo, twoDaysAgo - 30 * 24 * 60 * 60 * 1000, twoDaysAgo);
  csDb.close();

  // 5. Legacy OpenCode 2 database (session_v2 + session_message + session_part + credential)
  const ocDb = await openSqliteDb(path.join(opencodeDataDir, 'opencode.db'));
  ocDb.exec(`
    CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT NOT NULL, label TEXT, active INTEGER);
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, directory TEXT NOT NULL,
      title TEXT, metadata TEXT, cost REAL DEFAULT 0, tokens_input INTEGER DEFAULT 0,
      tokens_output INTEGER DEFAULT 0, tokens_reasoning INTEGER DEFAULT 0,
      tokens_cache_read INTEGER DEFAULT 0, tokens_cache_write INTEGER DEFAULT 0,
      agent TEXT, model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
      time_archived INTEGER, time_idle INTEGER, idle_outcome TEXT
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
      time_created INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE session_part (
      message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
      data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal)
    );
  `);
  ocDb.prepare('INSERT INTO credential(id, integration_id, label, active) VALUES (?, ?, ?, ?)').run('cred_1', 'openai', 'OpenAI', 1);
  const insertSession = ocDb.prepare(
    `INSERT INTO session_v2 (id, project_id, directory, title, agent, model, time_created, time_updated)
     VALUES (?, 'prj_test', ?, ?, 'build', ?, ?, ?)`,
  );
  const modelJson = JSON.stringify({ providerID: 'openai', id: 'gpt-6-astra' });
  insertSession.run('ses_active_recent', projectDir, 'Active Task', modelJson, twoDaysAgo, twoDaysAgo);
  insertSession.run('ses_settled_explicit', projectDir, 'Settled Task', modelJson, twoDaysAgo, twoDaysAgo);

  ocDb
    .prepare('INSERT INTO session_message(id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)')
    .run('msg_u1', 'ses_active_recent', 'user', twoDaysAgo, JSON.stringify({ time: { created: twoDaysAgo }, text: 'Hello Yuri' }));
  ocDb
    .prepare('INSERT INTO session_message(id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)')
    .run(
      'msg_a1',
      'ses_active_recent',
      'assistant',
      twoDaysAgo + 1000,
      JSON.stringify({ time: { created: twoDaysAgo + 1000, completed: twoDaysAgo + 2000 }, agent: 'build', content: [] }),
    );
  ocDb
    .prepare('INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(
      'msg_a1',
      'ses_active_recent',
      0,
      'text',
      null,
      twoDaysAgo + 1500,
      twoDaysAgo + 1500,
      JSON.stringify({ type: 'text', text: 'Migrated answer from OpenCode 2' }),
    );
  ocDb.close();

  // 6. Legacy OpenCode config + models cache + custom agent
  fs.writeFileSync(
    path.join(opencodeConfigDir, 'opencode.jsonc'),
    `{
      // user custom provider
      "providers": {
        "openai": {
          "models": {
            "gpt-6-astra": { "name": "GPT-6 Astra", "limit": { "context": 256000, "output": 32000 } }
          }
        }
      },
      "mcp": { "context7": { "type": "remote", "url": "https://mcp.example.invalid" } }
    }`,
  );
  fs.writeFileSync(
    path.join(opencodeConfigDir, 'agents', 'reviewer.md'),
    '---\nmode: primary\ndescription: Code reviewer\n---\nReview carefully.\n',
  );
  fs.writeFileSync(
    path.join(opencodeCacheDir, 'models.json'),
    JSON.stringify({ openai: { id: 'openai', name: 'OpenAI', models: {} } }),
  );

  return {
    yuriConfigDir,
    electronAppDataDir,
    opencodeDataDir,
    opencodeConfigDir,
    opencodeCacheDir,
    projectDir,
    projectId,
  };
}

describe('seamless Electron legacy migration and local OpenCode state', () => {
  it('migrates projects, session settle state, and sessions in devMode while strictly isolating assistants, scheduled tasks, Relay, and IM channels', async () => {
    const root = mkTmpDir('yuri-mig-');
    const sources = await seedLegacySources(root);
    fs.mkdirSync(path.join(sources.yuriConfigDir, 'assistant-workspaces', 'asst_migrated_1'), { recursive: true });
    fs.writeFileSync(path.join(sources.yuriConfigDir, 'assistant-workspaces', 'asst_migrated_1', 'notes.txt'), 'prod-only');
    const dataDir = path.join(root, 'target-dev-data');

    const config = buildGatewayConfig({ dataDir, devMode: true, runtime: 'desktop', opencodeMode: 'builtin' });
    const first = await runLegacyMigration(config, {
      yuriConfigDir: sources.yuriConfigDir,
      electronAppDataDir: sources.electronAppDataDir,
      opencodeDataDir: sources.opencodeDataDir,
    });

    expect(first.ran).toBe(true);
    expect(first.settingsMigrated).toBe(true);
    expect(first.projectsMigrated).toBe(1); // dead tmp fixture filtered out
    expect(first.assistantsMigrated).toBe(0);
    expect(first.scheduledTasksMigrated).toBe(0);
    expect(first.sessionIndexMigrated).toBe(true);
    expect(first.sessionsMigrated).toBe(2);
    expect(first.contentSearchMigrated).toBe(true);
    expect(first.contentSearchSessionsMigrated).toBe(1);
    expect(first.contentSearchMessagesMigrated).toBe(1);

    // Dev isolation: production Relay, live IM channels, passkeys, assistants, and scheduled tasks are NEVER migrated in devMode
    const migratedSettings = JSON.parse(fs.readFileSync(config.settingsPath, 'utf8'));
    expect(migratedSettings.sidebarBrandName).toBe('Yuri Pro');
    expect(migratedSettings.privateRelay).toBeUndefined();
    expect(migratedSettings.relayHostId).toBeUndefined();
    expect(migratedSettings.relayHostToken).toBeUndefined();
    expect(migratedSettings.desktopLanAccessEnabled).toBeUndefined();
    expect(fs.existsSync(path.join(dataDir, 'channels'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'weixin'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'ui-passkeys.json'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'assistant-workspaces'))).toBe(false);
    expect(fs.existsSync(config.assistantsDbPath)).toBe(false);
    expect(fs.existsSync(config.scheduledTasksDbPath)).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'magic-prompts.json'))).toBe(true);
    expect(first.auxFilesCopied).toContain('speech/');
    expect(fs.existsSync(path.join(dataDir, 'speech', 'settings.json'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'speech', 'settings.json'), 'utf8'))).toMatchObject({
      voiceProvider: 'volcengine',
      showMessageTTSButtons: true,
      sttProvider: 'volcengine',
      dictationEnabled: true,
    });

    // Second run is strictly idempotent
    const second = await runLegacyMigration(config, {
      yuriConfigDir: sources.yuriConfigDir,
      electronAppDataDir: sources.electronAppDataDir,
      opencodeDataDir: sources.opencodeDataDir,
    });
    expect(second.ran).toBe(false);
    expect(second.skippedReason).toBe('already-migrated');
  });

  it('migrates full production state including assistants, workspaces, scheduled tasks, and IM channels when devMode is false', async () => {
    const root = mkTmpDir('yuri-mig-prod-');
    const sources = await seedLegacySources(root);
    fs.mkdirSync(path.join(sources.yuriConfigDir, 'assistant-workspaces', 'asst_migrated_1'), { recursive: true });
    fs.writeFileSync(path.join(sources.yuriConfigDir, 'assistant-workspaces', 'asst_migrated_1', 'notes.txt'), 'prod-only');
    const dataDir = path.join(root, 'target-prod-data');

    const config = buildGatewayConfig({ dataDir, devMode: false, runtime: 'desktop', opencodeMode: 'builtin' });
    const first = await runLegacyMigration(config, {
      yuriConfigDir: sources.yuriConfigDir,
      electronAppDataDir: sources.electronAppDataDir,
      opencodeDataDir: sources.opencodeDataDir,
    });

    expect(first.ran).toBe(true);
    expect(first.projectsMigrated).toBe(1);
    expect(first.assistantsMigrated).toBe(1);
    expect(first.scheduledTasksMigrated).toBe(1);
    expect(fs.existsSync(path.join(dataDir, 'assistant-workspaces', 'asst_migrated_1', 'notes.txt'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'channels', 'wecom.json'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'weixin', 'state.json'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'ui-passkeys.json'))).toBe(true);
    const migratedSettings = JSON.parse(fs.readFileSync(config.settingsPath, 'utf8'));
    expect(migratedSettings.relayHostId).toBe('prod-host-id');
  });

  it('boots gateway end-to-end with populated session-index, active vs settled parity, catalog schemaVersion, and lazy message hydration', async () => {
    const root = mkTmpDir('yuri-mig-e2e-');
    const sources = await seedLegacySources(root);
    const dataDir = path.join(root, 'target-e2e-data');

    const loadCatalog = createLocalOpenCodeCatalog({
      paths: {
        configDir: sources.opencodeConfigDir,
        dataDir: sources.opencodeDataDir,
        cacheDir: sources.opencodeCacheDir,
      },
    });
    const historyReader = createOpenCodeHistoryReader({
      configDir: sources.opencodeConfigDir,
      dataDir: sources.opencodeDataDir,
      cacheDir: sources.opencodeCacheDir,
    });

    const config = buildGatewayConfig({ dataDir, devMode: false, runtime: 'test', opencodeMode: 'builtin' });
    const imported = await runLegacyMigration(config, {
      yuriConfigDir: sources.yuriConfigDir,
      electronAppDataDir: sources.electronAppDataDir,
      opencodeDataDir: sources.opencodeDataDir,
    });
    expect(imported.ran).toBe(true);
    const server = await startGatewayServer({
      listen: false,
      dataDir,
      runtime: 'test',
      devMode: false,
      messageQueueDispatchIntervalMs: 0,
      runtimeOptions: {
        loadCatalog,
        historyReader,
      },
    });

    try {
      server.sessions.index.enqueue([sources.projectDir], { startup: true });
      await server.sessions.index.whenIdle();
      // 1. The refreshed index preserves active vs settled and pins.
      const idxRes = await server.fetch(new Request('http://127.0.0.1/api/yuri/session-index'));
      expect(idxRes.status).toBe(200);
      const idx = (await idxRes.json()) as {
        available: boolean;
        pinnedSessionIds: string[];
        directories: Array<{ directory: string; sessions: Array<{ id: string; time: { settled?: number; pinned?: number } }> }>;
      };
      expect(idx.available).toBe(true);
      expect(idx.pinnedSessionIds).toContain('ses_active_recent');
      const sessions = idx.directories.flatMap((d) => d.sessions);
      const activeTask = sessions.find((s) => s.id === 'ses_active_recent');
      const settledTask = sessions.find((s) => s.id === 'ses_settled_explicit');
      expect(activeTask).toBeDefined();
      expect(activeTask?.time.settled).toBeUndefined(); // NOT falsely settled!
      expect(settledTask?.time.settled).toBeGreaterThan(0); // explicit settle preserved!

      // 2. Historical messages + session_part hydrate lazily on demand
      const msgRes = await server.fetch(new Request('http://127.0.0.1/api/session/ses_active_recent/message'));
      expect(msgRes.status).toBe(200);
      const msgPayload = (await msgRes.json()) as { data: Array<{ id: string; text?: string; content?: Array<{ text?: string }> }> };
      expect(msgPayload.data).toHaveLength(2);
      expect(msgPayload.data[0]?.text).toBe('Hello Yuri');
      expect(msgPayload.data[1]?.content?.[0]?.text).toBe('Migrated answer from OpenCode 2');

      // 3. Provider catalog & bootstrap settings carry schemaVersion: 1 and real models/agents
      const catRes = await server.fetch(new Request('http://127.0.0.1/api/config/catalog/providers'));
      expect(catRes.status).toBe(200);
      const cat = (await catRes.json()) as { schemaVersion: number; providers: Array<{ id: string; models: Record<string, unknown> }> };
      expect(cat.schemaVersion).toBe(1);
      expect(cat.providers.some((p) => p.id === 'openai' && 'gpt-6-astra' in p.models)).toBe(true);

      const bootRes = await server.fetch(new Request('http://127.0.0.1/api/config/settings/bootstrap'));
      expect(bootRes.status).toBe(200);
      const boot = (await bootRes.json()) as { schemaVersion: number; defaultVariant?: string };
      expect(boot.schemaVersion).toBe(1);
      expect(boot.defaultVariant).toBe('high');

      const agentRes = await server.fetch(new Request('http://127.0.0.1/api/agent'));
      const agents = (await agentRes.json()) as { data: Array<{ id: string }> };
      expect(agents.data.map((a) => a.id)).toContain('build');
      expect(agents.data.map((a) => a.id)).toContain('reviewer');

      // 4. Assistants & scheduled tasks migrated seamlessly
      const asstRes = await server.fetch(new Request('http://127.0.0.1/api/yuri/assistants/snapshot'));
      const asst = (await asstRes.json()) as { assistants: Array<{ id: string; name: string }> };
      expect(asst.assistants.some((a) => a.id === 'asst_migrated_1' && a.name === 'Yuri Assistant')).toBe(true);

      const schedRes = await server.fetch(new Request('http://127.0.0.1/api/yuri/scheduled-tasks'));
      const sched = (await schedRes.json()) as { tasks: Array<{ projectId: string; task: { id: string; name: string } }> };
      expect(sched.tasks.some((t) => t.projectId === sources.projectId && t.task.id === 'task_daily_1')).toBe(true);

      // 5. Global content search FTS5 index migrated from Electron is immediately searchable on boot
      const csRes = await server.fetch(new Request('http://127.0.0.1/api/yuri/content-search?q=vps-gateway-probe&limit=10'));
      expect(csRes.status).toBe(200);
      const csPayload = (await csRes.json()) as {
        hits: Array<{ sessionID: string; messageID: string; role: string; title: string; directory: string; snippet: string }>;
        index: { initializationRequired: boolean; sessions: number; messages: number };
      };
      expect(csPayload.index.initializationRequired).toBe(false);
      expect(csPayload.hits.some((h) => h.sessionID === 'ses_active_recent' && h.messageID === 'msg_a1' && h.snippet.includes('vps-gateway-probe'))).toBe(true);
      expect(csPayload.hits.some((h) => h.sessionID === 'ses_expired_old')).toBe(false);

      // 6. Speech / voice (TTS + ASR) configuration migrated from ~/.config/yuri/speech/ is served live
      const voiceRes = await server.fetch(new Request('http://127.0.0.1/api/voice/settings'));
      expect(voiceRes.status).toBe(200);
      const voicePayload = (await voiceRes.json()) as {
        configured: boolean;
        voiceProvider: string;
        showMessageTTSButtons: boolean;
        sttProvider: string;
        dictationEnabled: boolean;
      };
      expect(voicePayload).toMatchObject({
        configured: true,
        voiceProvider: 'volcengine',
        showMessageTTSButtons: true,
        sttProvider: 'volcengine',
        dictationEnabled: true,
      });

      // 7. Session unread state migrated with monotonic watermark (row.revision <= snapshot.revision)
      const unreadRes = await server.fetch(new Request('http://127.0.0.1/api/yuri/session-unread'));
      expect(unreadRes.status).toBe(200);
      const unreadSnap = (await unreadRes.json()) as {
        revision: number;
        sessions: Record<string, { directory: string; unreadCount: number; revision: number; manual: boolean; hasError: boolean }>;
      };
      expect(unreadSnap.revision).toBeGreaterThanOrEqual(1200);
      expect(unreadSnap.sessions.ses_active_recent).toMatchObject({
        directory: sources.projectDir,
        unreadCount: 2,
        revision: 1150,
      });
      for (const row of Object.values(unreadSnap.sessions)) {
        expect(row.revision).toBeLessThanOrEqual(unreadSnap.revision);
      }

      const markReadRes = await server.fetch(
        new Request('http://127.0.0.1/api/yuri/session-unread/ses_active_recent', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ unread: false, expectedRevision: 1150 }),
        }),
      );
      expect(markReadRes.status).toBe(200);
      const afterRead = (await markReadRes.json()) as typeof unreadSnap;
      expect(afterRead.revision).toBeGreaterThan(unreadSnap.revision);
      expect(afterRead.sessions.ses_active_recent?.unreadCount).toBe(0);
      expect(afterRead.sessions.ses_active_recent?.revision).toBe(afterRead.revision);
    } finally {
      await server.stop();
    }
  });

  it('seamlessly upgrades an existing v1 migration marker to v2 by backfilling content-search without overwriting settings', async () => {
    const root = mkTmpDir('yuri-mig-v1-up-');
    const sources = await seedLegacySources(root);
    const dataDir = path.join(root, 'target-v1-data');
    fs.mkdirSync(dataDir, { recursive: true });

    // Simulate an installation that already completed v1 migration with custom gateway settings
    const config = buildGatewayConfig({ dataDir, devMode: true, runtime: 'desktop', opencodeMode: 'builtin' });
    fs.writeFileSync(
      config.settingsPath,
      JSON.stringify({ sidebarBrandName: 'Gateway Custom Brand', projects: [{ id: sources.projectId, path: sources.projectDir, label: 'yuri' }] }),
    );
    fs.writeFileSync(
      path.join(dataDir, '.yuri-legacy-migration-v1.json'),
      JSON.stringify({
        version: 1,
        migratedAt: Date.now() - 1000,
        devMode: true,
        summary: { ran: true, settingsMigrated: true, projectsMigrated: 1, sessionsMigrated: 0, auxFilesCopied: [] },
      }),
    );

    const upgraded = await runLegacyMigration(config, {
      yuriConfigDir: sources.yuriConfigDir,
      electronAppDataDir: sources.electronAppDataDir,
      opencodeDataDir: sources.opencodeDataDir,
    });
    expect(upgraded.ran).toBe(true);
    expect(upgraded.contentSearchMigrated).toBe(true);
    expect(upgraded.contentSearchSessionsMigrated).toBe(1);
    expect(upgraded.contentSearchMessagesMigrated).toBe(1);
    expect(upgraded.sessionsMigrated).toBe(2);
    // Existing gateway settings were NOT overwritten
    expect(JSON.parse(fs.readFileSync(config.settingsPath, 'utf8')).sidebarBrandName).toBe('Gateway Custom Brand');

    // Subsequent run is strictly skipped as already-migrated
    const again = await runLegacyMigration(config, {
      yuriConfigDir: sources.yuriConfigDir,
      electronAppDataDir: sources.electronAppDataDir,
      opencodeDataDir: sources.opencodeDataDir,
    });
    expect(again.ran).toBe(false);
    expect(again.skippedReason).toBe('already-migrated');
  });

  it('upgrades an existing v2 marker to v3 by backfilling speech/ without overwriting existing speech settings', async () => {
    const root = mkTmpDir('yuri-mig-v2-up-');
    const sources = await seedLegacySources(root);

    // Case A: v2 installation missing speech/ -> backfills speech/
    const dataDirA = path.join(root, 'target-v2-missing-speech');
    fs.mkdirSync(dataDirA, { recursive: true });
    const configA = buildGatewayConfig({ dataDir: dataDirA, devMode: true, runtime: 'desktop', opencodeMode: 'builtin' });
    fs.writeFileSync(
      path.join(dataDirA, '.yuri-legacy-migration-v1.json'),
      JSON.stringify({
        version: 2,
        migratedAt: Date.now() - 1000,
        devMode: true,
        summary: { ran: true, settingsMigrated: true, contentSearchMigrated: true, auxFilesCopied: [] },
      }),
    );

    const upgradedA = await runLegacyMigration(configA, {
      yuriConfigDir: sources.yuriConfigDir,
      electronAppDataDir: sources.electronAppDataDir,
      opencodeDataDir: sources.opencodeDataDir,
    });
    expect(upgradedA.ran).toBe(true);
    expect(upgradedA.auxFilesCopied).toContain('speech/');
    expect(fs.existsSync(path.join(dataDirA, 'speech', 'settings.json'))).toBe(true);

    // Case B: v2 installation already has user-saved speech/settings.json -> never overwritten
    const dataDirB = path.join(root, 'target-v2-existing-speech');
    fs.mkdirSync(path.join(dataDirB, 'speech'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDirB, 'speech', 'settings.json'),
      JSON.stringify({ voiceProvider: 'say', showMessageTTSButtons: false, dictationEnabled: false }),
    );
    const configB = buildGatewayConfig({ dataDir: dataDirB, devMode: true, runtime: 'desktop', opencodeMode: 'builtin' });
    fs.writeFileSync(
      path.join(dataDirB, '.yuri-legacy-migration-v1.json'),
      JSON.stringify({
        version: 2,
        migratedAt: Date.now() - 1000,
        devMode: true,
        summary: { ran: true, settingsMigrated: true, contentSearchMigrated: true, auxFilesCopied: [] },
      }),
    );

    const upgradedB = await runLegacyMigration(configB, {
      yuriConfigDir: sources.yuriConfigDir,
      electronAppDataDir: sources.electronAppDataDir,
      opencodeDataDir: sources.opencodeDataDir,
    });
    expect(upgradedB.ran).toBe(true);
    expect(upgradedB.auxFilesCopied).not.toContain('speech/');
    expect(JSON.parse(fs.readFileSync(path.join(dataDirB, 'speech', 'settings.json'), 'utf8'))).toMatchObject({
      voiceProvider: 'say',
      showMessageTTSButtons: false,
      dictationEnabled: false,
    });
  });

  it('migrates SSH/CLI legacy data in-place when dataDir equals yuriConfigDir without clobbering existing files', async () => {
    const root = mkTmpDir('yuri-mig-ssh-inplace-');
    const sources = await seedLegacySources(root);

    // Move legacy SQLite DBs (including WAL/SHM sidecars) into yuriConfigDir (matching legacy Linux/macOS CLI & SSH-remote layout).
    for (const dbName of ['session-index.sqlite', 'content-search.sqlite']) {
      for (const suffix of ['', '-wal', '-shm']) {
        const src = path.join(sources.electronAppDataDir, `${dbName}${suffix}`);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(sources.yuriConfigDir, `${dbName}${suffix}`));
        }
      }
    }
    fs.writeFileSync(
      path.join(sources.yuriConfigDir, 'remote-clients.json'),
      JSON.stringify({ clients: [{ id: 'cli-1', tokenHash: 'preserved-hash' }] }),
    );

    const config = buildGatewayConfig({
      dataDir: sources.yuriConfigDir,
      devMode: false,
      runtime: 'ssh-remote',
      opencodeMode: 'shared-service',
    });

    const summary = await runLegacyMigration(config, {
      yuriConfigDir: sources.yuriConfigDir,
      electronAppDataDir: path.join(root, 'missing-electron-dir'),
      opencodeDataDir: sources.opencodeDataDir,
    });

    expect(summary.ran).toBe(true);
    expect(summary.scheduledTasksMigrated).toBe(1);
    expect(summary.sessionIndexMigrated).toBe(true);
    expect(summary.contentSearchMigrated).toBe(true);
    expect(summary.contentSearchSessionsMigrated).toBe(1);
    expect(summary.contentSearchMessagesMigrated).toBe(1);

    // Existing remote-clients.json & settings.json remain intact in place
    expect(JSON.parse(fs.readFileSync(path.join(sources.yuriConfigDir, 'remote-clients.json'), 'utf8'))).toEqual({
      clients: [{ id: 'cli-1', tokenHash: 'preserved-hash' }],
    });

    // Verify in-place migrated runtime_key rows in session-index.sqlite & content-search.sqlite
    const gwKey = crypto.createHash('sha256').update('local-managed-opencode').digest('hex');
    const idxDb = await openSqliteDb(config.sessionIndexDbPath, { readonly: true });
    try {
      const pins = idxDb.prepare('SELECT session_id FROM session_pin WHERE runtime_key = ?').all<{ session_id: string }>(gwKey);
      expect(pins.map((p) => p.session_id)).toEqual(['ses_active_recent']);
    } finally {
      idxDb.close();
    }

    const csDb = await openSqliteDb(config.contentSearchDbPath, { readonly: true });
    try {
      const sessions = csDb.prepare('SELECT id FROM search_session WHERE runtime = ?').all<{ id: string }>(gwKey);
      expect(sessions.map((s) => s.id)).toEqual(['ses_active_recent']);
    } finally {
      csDb.close();
    }

    // Re-running is idempotent and skipped cleanly
    const second = await runLegacyMigration(config, {
      yuriConfigDir: sources.yuriConfigDir,
      electronAppDataDir: path.join(root, 'missing-electron-dir'),
      opencodeDataDir: sources.opencodeDataDir,
    });
    expect(second.ran).toBe(false);
    expect(second.skippedReason).toBe('already-migrated');
  });

  it('migrates from yuriConfigDir even when dataDir equals electronAppDataDir (Linux default layout)', async () => {
    const root = mkTmpDir('yuri-mig-linux-xdg-');
    const sources = await seedLegacySources(root);
    fs.writeFileSync(
      path.join(sources.yuriConfigDir, 'remote-clients.json'),
      JSON.stringify({ clients: [{ id: 'ssh-client', tokenHash: 'hash-1' }] }),
    );

    const linuxDataDir = path.join(root, 'linux-xdg-data-yuri');
    fs.mkdirSync(linuxDataDir, { recursive: true });
    const config = buildGatewayConfig({
      dataDir: linuxDataDir,
      devMode: false,
      runtime: 'ssh-remote',
      opencodeMode: 'shared-service',
    });

    const summary = await runLegacyMigration(config, {
      yuriConfigDir: sources.yuriConfigDir,
      electronAppDataDir: linuxDataDir,
      opencodeDataDir: sources.opencodeDataDir,
    });

    expect(summary.ran).toBe(true);
    expect(summary.settingsMigrated).toBe(true);
    expect(summary.projectsMigrated).toBe(1);
    expect(summary.scheduledTasksMigrated).toBe(1);
    expect(summary.auxFilesCopied).toContain('remote-clients.json');
    expect(fs.existsSync(path.join(linuxDataDir, 'remote-clients.json'))).toBe(true);
  });

  it('migrates legacy remote-hosts.sqlite remote projects and backfills existing v4 markers without overwriting', async () => {
    const tmp = mkTmpDir('yuri-mig-remote-hosts-');
    const sources = await seedLegacySources(tmp);

    // Seed an empty Electron remote-hosts.sqlite alongside populated ~/.config/yuri/remote-hosts.sqlite.
    const emptyElectronDb = await openSqliteDb(path.join(sources.electronAppDataDir, 'remote-hosts.sqlite'));
    emptyElectronDb.exec(`
      CREATE TABLE remote_project (id TEXT PRIMARY KEY, host_id TEXT NOT NULL, path TEXT NOT NULL,
        remote_project_id TEXT NOT NULL, metadata TEXT NOT NULL, state TEXT NOT NULL, added_at INTEGER NOT NULL, paths TEXT);
    `);
    emptyElectronDb.close();

    const legacyRemoteDb = await openSqliteDb(path.join(sources.yuriConfigDir, 'remote-hosts.sqlite'));
    legacyRemoteDb.exec(`
      CREATE TABLE remote_project (id TEXT PRIMARY KEY, host_id TEXT NOT NULL, path TEXT NOT NULL,
        remote_project_id TEXT NOT NULL, metadata TEXT NOT NULL, state TEXT NOT NULL, added_at INTEGER NOT NULL, paths TEXT);
      CREATE TABLE remote_host_authority (host_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL);
      CREATE TABLE remote_hub_identity (id TEXT PRIMARY KEY);
      CREATE TABLE remote_host_display (id TEXT PRIMARY KEY, name TEXT NOT NULL, source TEXT NOT NULL);
      CREATE TABLE remote_organization (host_id TEXT NOT NULL, kind TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY(host_id, kind));
    `);
    legacyRemoteDb.prepare('INSERT INTO remote_hub_identity (id) VALUES (?)').run('legacy-hub-1');
    legacyRemoteDb.prepare('INSERT INTO remote_host_authority (host_id, instance_id) VALUES (?, ?)').run('ssh-box-1', 'inst-1');
    legacyRemoteDb.prepare('INSERT INTO remote_host_display (id, name, source) VALUES (?, ?, ?)').run('ssh-box-1', 'Build Box', 'ssh');
    legacyRemoteDb.prepare(
      'INSERT INTO remote_project (id, host_id, path, remote_project_id, metadata, state, added_at, paths) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('rp-1', 'ssh-box-1', '/data/workspace/mmbiz', 'proj-mmbiz', '{"label":"mmbiz"}', 'ok', 1000, null);
    legacyRemoteDb.prepare(
      'INSERT INTO remote_organization (host_id, kind, snapshot) VALUES (?, ?, ?)',
    ).run('ssh-box-1', 'worktrees', '{"projectDirectories":{}}');
    legacyRemoteDb.close();

    const dataDir = path.join(tmp, 'gateway-data-v4-upgrade');
    fs.mkdirSync(dataDir, { recursive: true });
    // Simulate a pre-v5 marker that already completed v4 before remote-hosts migration existed.
    fs.writeFileSync(
      path.join(dataDir, '.yuri-legacy-migration-v1.json'),
      JSON.stringify({
        version: 4,
        devMode: false,
        summary: {
          ran: true,
          settingsMigrated: true,
          projectsMigrated: 1,
          assistantsMigrated: 0,
          scheduledTasksMigrated: 0,
          sessionIndexMigrated: true,
          sessionsMigrated: 0,
          contentSearchMigrated: false,
          contentSearchSessionsMigrated: 0,
          contentSearchMessagesMigrated: 0,
          auxFilesCopied: [],
          assistantDbMerged: true,
          assistantAttachmentsCopied: true,
        },
      }),
    );

    const config = buildGatewayConfig({ dataDir, devMode: false });
    const upgraded = await runLegacyMigration(config, sources);
    expect(upgraded.ran).toBe(true);
    expect(upgraded.remoteHostsMigrated).toBe(true);
    expect(upgraded.remoteProjectsMigrated).toBe(1);
    expect(upgraded.auxFilesCopied).toContain('remote-hosts.sqlite');

    const dstDb = await openSqliteDb(config.remoteHostsDbPath, { readonly: true });
    const projects = dstDb.prepare('SELECT id, host_id, path FROM remote_project').all<{ id: string; host_id: string; path: string }>();
    const auth = dstDb.prepare('SELECT host_id, instance_id FROM remote_host_authority').all<{ host_id: string; instance_id: string }>();
    const display = dstDb.prepare('SELECT id, name, source FROM remote_host_display').all<{ id: string; name: string; source: string }>();
    const orgs = dstDb.prepare('SELECT host_id, kind FROM remote_organization').all<{ host_id: string; kind: string }>();
    dstDb.close();

    expect(projects).toEqual([{ id: 'rp-1', host_id: 'ssh-box-1', path: '/data/workspace/mmbiz' }]);
    expect(auth).toEqual([{ host_id: 'ssh-box-1', instance_id: 'inst-1' }]);
    expect(display).toEqual([{ id: 'ssh-box-1', name: 'Build Box', source: 'ssh' }]);
    expect(orgs).toEqual([{ host_id: 'ssh-box-1', kind: 'worktrees' }]);

    const second = await runLegacyMigration(config, sources);
    expect(second.ran).toBe(false);
    expect(second.skippedReason).toBe('already-migrated');
  });

  it('re-keys the migrated hubProjectLayout to the dev Hub identity while keeping order and collapsed', async () => {
    const root = mkTmpDir('yuri-mig-hub-layout-');
    const sources = await seedLegacySources(root);
    const settingsPath = path.join(sources.yuriConfigDir, 'settings.json');
    const legacy = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    legacy.hubProjectLayout = {
      hubId: 'legacy-electron-hub',
      order: ['remote-a', 'local-b', 'remote-c'],
      collapsed: ['remote-c'],
    };
    fs.writeFileSync(settingsPath, JSON.stringify(legacy));

    const legacyRemoteDb = await openSqliteDb(path.join(sources.yuriConfigDir, 'remote-hosts.sqlite'));
    legacyRemoteDb.exec(`
      CREATE TABLE remote_hub_identity (id TEXT PRIMARY KEY);
      INSERT INTO remote_hub_identity (id) VALUES ('legacy-electron-hub');
    `);
    legacyRemoteDb.close();

    const dataDir = path.join(root, 'target-dev-data');
    const config = buildGatewayConfig({ dataDir, devMode: true, runtime: 'desktop', opencodeMode: 'builtin' });
    await runLegacyMigration(config, sources);

    const dstDb = await openSqliteDb(config.remoteHostsDbPath, { readonly: true });
    const devHubId = dstDb.prepare('SELECT id FROM remote_hub_identity').get<{ id: string }>()?.id;
    dstDb.close();
    expect(devHubId).toBeTruthy();
    expect(devHubId).not.toBe('legacy-electron-hub');

    const migrated = JSON.parse(fs.readFileSync(config.settingsPath, 'utf8'));
    expect(migrated.hubProjectLayout).toEqual({
      hubId: devHubId,
      order: ['remote-a', 'local-b', 'remote-c'],
      collapsed: ['remote-c'],
    });
  });
});
