import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureAssistantSchema } from '../domains/assistants/schema.ts';
import { ensureScheduledTaskSchema } from '../domains/automation/scheduled-tasks.ts';
import { createLocalOpenCodeCatalog, createOpenCodeHistoryReader } from '../runtime/drivers/opencode-local-state.ts';
import { startGatewayServer } from '../server.ts';
import { buildGatewayConfig } from './config.ts';
import {
  getLocalUpgradeStatus,
  prepareLocalUpgrade,
  runLocalUpgradeBackfill,
  type LocalUpgradeSources,
} from './legacy-migration-upgrade.ts';
import { openSqliteDb } from './sqlite.ts';

const tempDirs: string[] = [];

function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface FixtureHandle {
  readonly root: string;
  readonly sources: LocalUpgradeSources;
  readonly projectDirA: string;
  readonly projectDirB: string;
  readonly projectIdA: string;
  readonly projectIdB: string;
  readonly opencodeConfigDir: string;
  readonly opencodeCacheDir: string;
  readonly totalSessions: number;
  readonly archivedCount: number;
  readonly childCount: number;
  readonly openCodeDbPath: string;
}

async function seedUpgradeFixture(
  root: string,
  options: { readonly sessionCount?: number } = {},
): Promise<FixtureHandle> {
  const totalSessions = options.sessionCount ?? 10_000;
  const legacyGatewayDataDir = path.join(root, 'legacy-gateway');
  const yuriConfigDir = path.join(root, 'legacy-config-yuri');
  const electronAppDataDir = path.join(root, 'legacy-electron-appdata');
  const opencodeDataDir = path.join(root, 'legacy-opencode-data');
  const opencodeConfigDir = path.join(root, 'legacy-opencode-config');
  const opencodeCacheDir = path.join(root, 'legacy-opencode-cache');

  // Two distinct local projects with the EXACT same basename/title ("app") to prove no name collision
  const projectDirA = path.join(root, 'team-alpha', 'app');
  const projectDirB = path.join(root, 'team-beta', 'app');

  for (const dir of [
    legacyGatewayDataDir,
    yuriConfigDir,
    electronAppDataDir,
    opencodeDataDir,
    opencodeConfigDir,
    opencodeCacheDir,
    projectDirA,
    projectDirB,
    path.join(yuriConfigDir, 'speech'),
    path.join(yuriConfigDir, 'yuri-config'),
    path.join(yuriConfigDir, 'project-icons'),
    path.join(yuriConfigDir, 'prompt-attachments', 'ab'),
    path.join(yuriConfigDir, 'assistant-workspaces', 'asst_1'),
    path.join(yuriConfigDir, 'message-queue-attachments'),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const projectIdA = 'prj_alpha_app';
  const projectIdB = 'prj_beta_app';

  // 1. Legacy settings.json containing BOTH local projects (same title!), a legacy remote project,
  //    AND sensitive legacy Relay/pairing/auth fields that MUST be stripped in ALL modes.
  fs.writeFileSync(
    path.join(yuriConfigDir, 'settings.json'),
    JSON.stringify({
      projects: [
        { id: projectIdA, path: projectDirA, label: 'app' },
        { id: projectIdB, path: projectDirB, label: 'app' },
        { id: 'remote_old_1', hostId: 'legacy-relay-host', path: '/srv/remote/app', label: 'Remote App' },
      ],
      activeProjectId: projectIdA,
      lastDirectory: projectDirA,
      defaultModel: 'openai/gpt-6-astra',
      defaultVariant: 'high',
      favoriteModels: ['openai/gpt-6-astra'],
      hubProjectLayout: {
        hubId: 'old-hub-id',
        order: [projectIdB, projectIdA, 'remote_old_1'],
        collapsed: ['remote_old_1'],
      },
      // Legacy credentials/relay settings that MUST NEVER survive upgrade
      privateRelay: { enabled: true, url: 'wss://retired-relay.example.invalid' },
      relayHostId: 'legacy-relay-host-id',
      relayHostToken: 'legacy-relay-secret-token',
      relayUrl: 'wss://retired-relay.example.invalid',
      relayClientTokens: [{ id: 'c1', token: 'secret' }],
      remoteClients: [{ id: 'rc1' }],
      pairedClients: [{ id: 'pc1' }],
      uiPasswordHash: 'scrypt:old-hash',
      desktopLanAccessEnabled: true,
      publicOrigin: 'https://old.example.invalid',
      remoteHosts: [{ id: 'old-ssh-1', host: '10.0.0.9', user: 'ops', source: 'ssh' }],
    }),
  );

  // Forbidden legacy identity/pairing files that MUST NEVER be copied
  fs.writeFileSync(path.join(yuriConfigDir, 'ui-passkeys.json'), JSON.stringify([{ id: 'old-pk' }]));
  fs.writeFileSync(path.join(yuriConfigDir, 'remote-clients.json'), JSON.stringify({ clients: [{ id: 'old-paired', tokenHash: 'abc' }] }));
  fs.writeFileSync(path.join(yuriConfigDir, 'apns-tokens.json'), JSON.stringify({ tokens: ['old-apns'] }));

  // Allowed user config files (metadata, order, folders, speech, plugins, attachments)
  fs.writeFileSync(
    path.join(yuriConfigDir, 'sessions-metadata.json'),
    JSON.stringify({
      ses_00001: { yuri: { archive: { archivedAt: 1700000001000 } } },
    }),
  );
  fs.writeFileSync(
    path.join(yuriConfigDir, 'session-order.json'),
    JSON.stringify({
      revision: 7,
      sessionOrderByScope: { [projectDirA]: ['ses_00002', 'ses_00000'] },
      sessionOrderActivityByScope: { [projectDirA]: { ses_00002: 1700000099000 } },
    }),
  );
  fs.writeFileSync(
    path.join(yuriConfigDir, 'sessions-directories.json'),
    JSON.stringify({ version: 1, foldersMap: { f1: { name: 'Important', sessionIds: ['ses_00000'] } }, collapsedFolderIds: [], updatedAt: 1700000005000 }),
  );
  fs.writeFileSync(path.join(yuriConfigDir, 'magic-prompts.json'), JSON.stringify({ prompts: [{ id: 'mp1', name: 'Summary' }] }));
  fs.writeFileSync(path.join(yuriConfigDir, 'speech', 'settings.json'), JSON.stringify({ voiceProvider: 'volcengine', sttProvider: 'volcengine', dictationEnabled: true }));
  fs.writeFileSync(path.join(yuriConfigDir, 'speech', 'asr-plugin-configs.json'), JSON.stringify({ 'plugin:demo:asr': { lang: 'zh' } }));
  fs.writeFileSync(path.join(yuriConfigDir, 'yuri-config', 'plugins.json'), JSON.stringify({ enabled: ['demo-gui-plugin'] }));
  fs.writeFileSync(path.join(yuriConfigDir, 'prompt-attachments', 'ab', 'pic.png'), 'png-bytes');
  fs.writeFileSync(path.join(yuriConfigDir, 'assistant-workspaces', 'asst_1', 'memo.md'), 'assistant note');
  fs.writeFileSync(path.join(yuriConfigDir, 'message-queue-attachments', 'obj_1'), 'queued-attachment');

  // 2. Legacy remote-hosts.sqlite (MUST NOT copy hub identity/authority/active remote_project; ONLY extract read-only display prefs)
  const legacyRemoteDb = await openSqliteDb(path.join(yuriConfigDir, 'remote-hosts.sqlite'));
  legacyRemoteDb.exec(`
    CREATE TABLE remote_hub_identity (id TEXT PRIMARY KEY);
    CREATE TABLE remote_host_authority (host_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL);
    CREATE TABLE remote_host_display (id TEXT PRIMARY KEY, name TEXT NOT NULL, source TEXT NOT NULL);
    CREATE TABLE remote_project (id TEXT PRIMARY KEY, host_id TEXT NOT NULL, path TEXT NOT NULL,
      remote_project_id TEXT NOT NULL, metadata TEXT NOT NULL, state TEXT NOT NULL, added_at INTEGER NOT NULL, paths TEXT);
  `);
  legacyRemoteDb.prepare('INSERT INTO remote_hub_identity(id) VALUES (?)').run('legacy-hub-identity-must-isolate');
  legacyRemoteDb.prepare('INSERT INTO remote_host_authority(host_id, instance_id) VALUES (?, ?)').run('old-ssh-1', 'old-inst-1');
  legacyRemoteDb.prepare('INSERT INTO remote_host_display(id, name, source) VALUES (?, ?, ?)').run('old-ssh-1', 'Build Box', 'ssh');
  legacyRemoteDb
    .prepare('INSERT INTO remote_project(id, host_id, path, remote_project_id, metadata, state, added_at, paths) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('rp-1', 'old-ssh-1', '/srv/remote/app', 'rproj-1', '{"label":"Remote App"}', 'ok', 1000, null);
  legacyRemoteDb.close();

  // 3. Legacy session-index.sqlite WITH UNCHECKPOINTED -wal transaction!
  const now = Date.now();
  const oldElectronRk = crypto.createHash('sha256').update('http://127.0.0.1:49999').digest('hex');
  const idxPath = path.join(electronAppDataDir, 'session-index.sqlite');
  const idxDb = await openSqliteDb(idxPath);
  idxDb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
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
  idxDb.prepare('INSERT INTO session_settle_baseline(runtime_key, baseline_at) VALUES (?, ?)').run(oldElectronRk, now - 14 * 86_400_000);
  idxDb.prepare('INSERT INTO session_summary(runtime_key, directory, session_id, title, created_at, updated_at, activity_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(oldElectronRk, projectDirA, 'ses_00000', 'Pinned Alpha Session', now - 2000, now - 1000, now - 1000);
  // Write a pin that lives ONLY in -wal by disabling autocheckpoint and keeping wal file around
  idxDb.prepare('INSERT INTO session_pin(runtime_key, session_id, pinned_at) VALUES (?, ?, ?)').run(oldElectronRk, 'ses_00000', now - 500);
  idxDb.prepare('INSERT INTO session_pin(runtime_key, session_id, pinned_at) VALUES (?, ?, ?)').run(oldElectronRk, `ses_${String(totalSessions - 1).padStart(5, '0')}`, now - 600);
  idxDb.prepare('INSERT INTO session_settle(runtime_key, session_id, override, settled_at) VALUES (?, ?, ?, ?)').run(oldElectronRk, 'ses_00002', 'settled', now - 400);
  // Snapshot the uncheckpointed -wal before close() checkpoints it, then restore -wal after close!
  const walSnapshot = fs.existsSync(`${idxPath}-wal`) ? fs.readFileSync(`${idxPath}-wal`) : null;
  const mainSnapshot = fs.readFileSync(idxPath);
  idxDb.close();
  if (walSnapshot && walSnapshot.length > 0) {
    fs.writeFileSync(idxPath, mainSnapshot);
    fs.writeFileSync(`${idxPath}-wal`, walSnapshot);
    fs.rmSync(`${idxPath}-shm`, { force: true });
  }

  // 4. Legacy session-unread.sqlite
  const unreadDb = await openSqliteDb(path.join(yuriConfigDir, 'session-unread.sqlite'));
  unreadDb.exec(`
    CREATE TABLE unread_meta (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL);
    INSERT INTO unread_meta VALUES (1, 900);
    CREATE TABLE session_unread (
      id TEXT PRIMARY KEY, directory TEXT NOT NULL DEFAULT '',
      unreadCount INTEGER NOT NULL DEFAULT 0, hasError INTEGER NOT NULL DEFAULT 0,
      manual INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
      terminal INTEGER NOT NULL DEFAULT 0, eventAt INTEGER NOT NULL DEFAULT 0,
      sequence INTEGER NOT NULL DEFAULT 0
    );
  `);
  unreadDb.prepare('INSERT INTO session_unread VALUES (?, ?, 3, 0, 0, 880, 1, ?, 5)').run('ses_00000', projectDirA, now - 1000);
  unreadDb.close();

  // 5. Legacy assistants.sqlite (with active watch that MUST NOT replay on upgrade)
  const asstDb = await openSqliteDb(path.join(yuriConfigDir, 'assistants.sqlite'));
  ensureAssistantSchema(asstDb, 1);
  asstDb
    .prepare(
      `INSERT INTO assistant_v2(assistant_id,revision,enabled,name,default_prompt,provider_id,model_id,created_at,updated_at,pinned_at)
       VALUES ('asst_1',1,1,'Upgrade Bot','','openai','gpt-6-astra',1000,2000,1500)`,
    )
    .run();
  asstDb
    .prepare(
      `INSERT INTO assistant_contact_watch(assistant_id,session_id,directory,status,active,resume_allowed,updated_at,message_id,remote_resume_pending)
       VALUES ('asst_1','ses_00000',?,'busy',1,1,2000,'msg_old',1)`,
    )
    .run(projectDirA);
  asstDb.close();

  // 6. Legacy scheduled-tasks.sqlite with BOTH task definitions AND execution receipts (including a stale 'running' run & result_pending=1)
  const schedDb = await openSqliteDb(path.join(legacyGatewayDataDir, 'scheduled-tasks.sqlite'));
  ensureScheduledTaskSchema(schedDb);
  schedDb
    .prepare(
      `INSERT INTO scheduled_task(project_id,task_id,name,enabled,schedule,execution,created_at,updated_at,next_run_at,last_run_at,last_status,last_session_id)
       VALUES (?,?,?,1,?,?,1000,2000,9999999999999,1900,'success','ses_00000')`,
    )
    .run(
      projectIdA,
      'task_1',
      'Nightly Audit',
      JSON.stringify({ kind: 'daily', times: ['22:00'], timezone: 'UTC' }),
      JSON.stringify({ kind: 'script', source: 'return { ok: true };' }),
    );
  schedDb
    .prepare(
      `INSERT INTO scheduled_task_run(run_id,project_id,task_id,task_name,trigger,status,session_id,directory,started_at,finished_at,duration_ms,result_pending)
       VALUES ('run_done_1',?,?, 'Nightly Audit','scheduled','success','ses_00000',?,1800,1900,100,1)`,
    )
    .run(projectIdA, 'task_1', projectDirA);
  schedDb
    .prepare(
      `INSERT INTO scheduled_task_run(run_id,project_id,task_id,task_name,trigger,status,session_id,directory,started_at,result_pending)
       VALUES ('run_inflight_2',?,?, 'Nightly Audit','scheduled','running','ses_00000',?,1950,1)`,
    )
    .run(projectIdA, 'task_1', projectDirA);
  schedDb.close();

  // 7. Legacy opencode.db with 10,000 sessions (archived, child sessions, both same-name projects, > 30d old)
  const openCodeDbPath = path.join(opencodeDataDir, 'opencode.db');
  const ocDb = await openSqliteDb(openCodeDbPath);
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

  const modelJson = JSON.stringify({ providerID: 'openai', id: 'gpt-6-astra' });
  const insertOcSession = ocDb.prepare(
    `INSERT INTO session_v2 (id, project_id, parent_id, directory, title, agent, model, time_created, time_updated, time_archived)
     VALUES (?, ?, ?, ?, ?, 'build', ?, ?, ?, ?)`,
  );

  let archivedCount = 0;
  let childCount = 0;
  const baseTs = now - 60 * 86_400_000;
  ocDb.transaction(() => {
    for (let i = 0; i < totalSessions; i += 1) {
      const id = `ses_${String(i).padStart(5, '0')}`;
      const isAlpha = i % 2 === 0;
      const dir = isAlpha ? projectDirA : projectDirB;
      const projId = isAlpha ? 'oc_proj_alpha' : 'oc_proj_beta';
      const isChild = i >= 10 && i % 10 === 0;
      const parentId = isChild ? `ses_${String(i - 2).padStart(5, '0')}` : null;
      const isArchived = !isChild && i % 7 === 0 && i > 0;
      const updated = baseTs + (totalSessions - i) * 1000;
      if (isChild) childCount += 1;
      if (isArchived) archivedCount += 1;
      insertOcSession.run(
        id,
        projId,
        parentId,
        dir,
        isChild ? `Child Session ${i}` : isArchived ? `Archived Session ${i}` : `Session ${i}`,
        modelJson,
        updated - 500,
        updated,
        isArchived ? updated + 100 : null,
      );
    }
  });

  // Historical messages remain in opencode.db (never bulk-copied)
  const oldestId = `ses_${String(totalSessions - 1).padStart(5, '0')}`;
  for (const sid of ['ses_00000', oldestId]) {
    ocDb
      .prepare('INSERT INTO session_message(id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)')
      .run(`msg_u_${sid}`, sid, 'user', now - 5000, JSON.stringify({ time: { created: now - 5000 }, text: `Original user question for ${sid}` }));
    ocDb
      .prepare('INSERT INTO session_message(id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)')
      .run(`msg_a_${sid}`, sid, 'assistant', now - 4000, JSON.stringify({ time: { created: now - 4000, completed: now - 3000 }, agent: 'build', content: [] }));
    ocDb
      .prepare('INSERT INTO session_part(message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(`msg_a_${sid}`, sid, 0, 'text', null, now - 3500, now - 3500, JSON.stringify({ type: 'text', text: `Original engine reply for ${sid}` }));
  }
  ocDb.close();

  fs.writeFileSync(
    path.join(opencodeConfigDir, 'opencode.jsonc'),
    JSON.stringify({
      providers: {
        openai: { models: { 'gpt-6-astra': { name: 'GPT-6 Astra' } } },
      },
    }),
  );

  return {
    root,
    sources: {
      legacyGatewayDataDir,
      yuriConfigDir,
      electronAppDataDir,
      opencodeDataDir,
    },
    projectDirA,
    projectDirB,
    projectIdA,
    projectIdB,
    opencodeConfigDir,
    opencodeCacheDir,
    totalSessions,
    archivedCount,
    childCount,
    openCodeDbPath,
  };
}

describe('local standalone upgrade (B01 & Spec Section 2)', () => {
  it('B01: recovers 10,000 sessions (archived, child, same-name projects) offline without legacy Relay credentials, preserves WAL data read-only, does not replay history, and continues chat on original runtime', async () => {
    const root = mkTmpDir('yuri-b01-');
    const fx = await seedUpgradeFixture(root, { sessionCount: 10_000 });
    const targetDir = path.join(root, 'target-nsh-data');

    // Record source file fingerprints to verify strict read-only preservation
    const srcSettingsBefore = fs.readFileSync(path.join(fx.sources.yuriConfigDir!, 'settings.json'), 'utf8');
    const srcRemoteBefore = fs.readFileSync(path.join(fx.sources.yuriConfigDir!, 'remote-hosts.sqlite'));

    const loadCatalog = createLocalOpenCodeCatalog({
      paths: {
        configDir: fx.opencodeConfigDir,
        dataDir: fx.sources.opencodeDataDir,
        cacheDir: fx.opencodeCacheDir,
      },
    });
    const historyReader = createOpenCodeHistoryReader({
      configDir: fx.opencodeConfigDir,
      dataDir: fx.sources.opencodeDataDir,
      cacheDir: fx.opencodeCacheDir,
    });

    let modelCallsDuringUpgrade = 0;
    const continuedTurns: Array<{ sessionId: string; promptText: string; historyCount: number }> = [];
    const server = await startGatewayServer({
      listen: false,
      dataDir: targetDir,
      runtime: 'test',
      devMode: false,
      opencodeMode: 'builtin',
      messageQueueDispatchIntervalMs: 0,
      localUpgradeSources: fx.sources,
      llmDelegate: {
        catalog: async () => ({ providers: [], models: [], connected: [] }),
        complete: async () => {
          modelCallsDuringUpgrade += 1;
          throw new Error('Upgrade must not invoke model calls');
        },
        createChatCompletion: async () => {
          modelCallsDuringUpgrade += 1;
          throw new Error('Upgrade must not invoke model calls');
        },
        stop: async () => {},
      },
      runtimeOptions: {
        loadCatalog,
        historyReader,
        turnExecutor: async (turn) => {
          continuedTurns.push({
            sessionId: turn.session.id,
            promptText: turn.prompt.text ?? '',
            historyCount: turn.history.length,
          });
          await turn.emitText(`Continued offline reply for ${turn.session.id}`);
        },
      },
    });

    try {
      // 1. Wait for background paginated backfill of all 10,000 sessions to finish
      await server.localUpgrade?.whenBackfillIdle();

      const status = await getLocalUpgradeStatus(targetDir);
      expect(status.state).toBe('completed');
      expect(status.mappedSessions).toBe(10_000);
      expect(status.verifiedSessions).toBe(10_000);
      expect(status.failedSources).toEqual([]);
      expect(modelCallsDuringUpgrade).toBe(0);
      expect(continuedTurns).toEqual([]);

      // 2. Strict isolation of legacy identity / Relay / pairing credentials (even in production devMode: false!)
      const migratedSettings = JSON.parse(fs.readFileSync(path.join(targetDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
      expect(migratedSettings.privateRelay).toBeUndefined();
      expect(migratedSettings.relayHostId).toBeUndefined();
      expect(migratedSettings.relayHostToken).toBeUndefined();
      expect(migratedSettings.relayUrl).toBeUndefined();
      expect(migratedSettings.relayClientTokens).toBeUndefined();
      expect(migratedSettings.remoteClients).toBeUndefined();
      expect(migratedSettings.pairedClients).toBeUndefined();
      expect(migratedSettings.uiPasswordHash).toBeUndefined();
      expect(migratedSettings.desktopLanAccessEnabled).toBeUndefined();
      expect(migratedSettings.publicOrigin).toBeUndefined();
      expect(migratedSettings.remoteHosts).toBeUndefined();
      expect(fs.existsSync(path.join(targetDir, 'ui-passkeys.json'))).toBe(false);
      expect(fs.existsSync(path.join(targetDir, 'apns-tokens.json'))).toBe(false);
      expect(fs.existsSync(path.join(targetDir, 'remote-clients.json'))).toBe(false);
      expect(fs.existsSync(path.join(targetDir, '.yuri-legacy-migration-v1.json'))).toBe(false);

      // Same-name local projects are preserved as distinct projects; legacy remote project is excluded from local projects
      const projects = migratedSettings.projects as Array<{ id: string; path: string; label?: string; hostId?: string }>;
      expect(projects).toHaveLength(2);
      expect(projects.map((p) => p.path).sort()).toEqual([fx.projectDirA, fx.projectDirB].sort());
      expect(projects.every((p) => !p.hostId)).toBe(true);
      expect(new Set(projects.map((p) => p.id)).size).toBe(2);

      // Legacy remote-hosts.sqlite hub identity / authority / active remote_project were NOT imported
      const remoteDb = await openSqliteDb(path.join(targetDir, 'remote-hosts.sqlite'), { readonly: true });
      try {
        const hasRemoteProject = remoteDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='remote_project'").get();
        if (hasRemoteProject) {
          expect(remoteDb.prepare('SELECT COUNT(*) AS c FROM remote_project').get<{ c: number }>()?.c).toBe(0);
        }
        const hasAuth = remoteDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='remote_host_authority'").get();
        if (hasAuth) {
          expect(remoteDb.prepare('SELECT COUNT(*) AS c FROM remote_host_authority').get<{ c: number }>()?.c).toBe(0);
        }
      } finally {
        remoteDb.close();
      }

      // Display preferences & SSH hints are stored separately in non-authoritative legacy_remote_reference
      const upgDb = await openSqliteDb(path.join(targetDir, 'local-upgrade.sqlite'), { readonly: true });
      try {
        const refs = upgDb.prepare('SELECT kind, ref_id, display_name FROM legacy_remote_reference ORDER BY kind, ref_id').all<{
          kind: string;
          ref_id: string;
          display_name: string;
        }>();
        expect(refs.some((r) => r.ref_id === 'old-ssh-1' && r.display_name === 'Build Box')).toBe(true);
        expect(refs.some((r) => r.ref_id === 'remote_old_1' || r.ref_id === 'rp-1')).toBe(true);

        // Verify full 10,000 entity mapping including archived & parent-child references
        const mappedArchived = upgDb
          .prepare("SELECT COUNT(*) AS c FROM local_upgrade_entity_map WHERE entity_kind = 'session' AND archived_at > 0 AND deleted_at IS NULL")
          .get<{ c: number }>()?.c;
        const mappedChildren = upgDb
          .prepare("SELECT COUNT(*) AS c FROM local_upgrade_entity_map WHERE entity_kind = 'session' AND parent_native_id IS NOT NULL AND deleted_at IS NULL")
          .get<{ c: number }>()?.c;
        expect(mappedArchived).toBe(fx.archivedCount);
        expect(mappedChildren).toBe(fx.childCount);
      } finally {
        upgDb.close();
      }

      // 3. No replay of historical tasks/runs or active assistant contact watches
      const schedDb = await openSqliteDb(path.join(targetDir, 'scheduled-tasks.sqlite'), { readonly: true });
      try {
        const runs = schedDb
          .prepare('SELECT run_id, status, error, result_pending FROM scheduled_task_run ORDER BY run_id')
          .all<{ run_id: string; status: string; error: string | null; result_pending: number }>();
        expect(runs).toEqual([
          { run_id: 'run_done_1', status: 'success', error: null, result_pending: 0 },
          { run_id: 'run_inflight_2', status: 'error', error: 'interrupted', result_pending: 0 },
        ]);
      } finally {
        schedDb.close();
      }

      const asstDb = await openSqliteDb(path.join(targetDir, 'assistants.sqlite'), { readonly: true });
      try {
        const watch = asstDb
          .prepare("SELECT active, remote_resume_pending FROM assistant_contact_watch WHERE assistant_id = 'asst_1'")
          .get<{ active: number; remote_resume_pending: number }>();
        expect(watch).toEqual({ active: 0, remote_resume_pending: 0 });
      } finally {
        asstDb.close();
      }

      // 4. WAL-only pin from session-index.sqlite survived read-only snapshot; oldest session #9999 is readable & continuable offline!
      const oldestId = 'ses_09999';
      const idxRes = await server.fetch(new Request('http://127.0.0.1/api/yuri/session-index'));
      expect(idxRes.status).toBe(200);
      const idxBody = (await idxRes.json()) as { pinnedSessionIds: string[] };
      expect(idxBody.pinnedSessionIds).toContain('ses_00000');
      expect(idxBody.pinnedSessionIds).toContain(oldestId);

      // Original transcript stays in opencode.db (not copied into builtin_messages before chatting)
      const builtinDb = await openSqliteDb(path.join(targetDir, 'opencode-builtin.sqlite'), { readonly: true });
      try {
        const copiedMessages = builtinDb.prepare('SELECT COUNT(*) AS c FROM builtin_messages').get<{ c: number }>()?.c;
        expect(copiedMessages).toBe(0);
        const builtinSessionCount = builtinDb.prepare('SELECT COUNT(*) AS c FROM builtin_sessions').get<{ c: number }>()?.c;
        expect(builtinSessionCount).toBe(10_000);
      } finally {
        builtinDb.close();
      }

      // Read original messages from the 10,000th (oldest, >30d) session offline
      const histRes = await server.fetch(new Request(`http://127.0.0.1/api/session/${oldestId}/message`));
      expect(histRes.status).toBe(200);
      const histPayload = (await histRes.json()) as { data: Array<{ text?: string; content?: Array<{ text?: string }> }> };
      expect(histPayload.data).toHaveLength(2);
      expect(histPayload.data[0]?.text).toBe(`Original user question for ${oldestId}`);
      expect(histPayload.data[1]?.content?.[0]?.text).toBe(`Original engine reply for ${oldestId}`);

      // Continue chatting on that historical session in the original runtime!
      const promptRes = await server.fetch(
        new Request(`http://127.0.0.1/api/session/${oldestId}/prompt`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'Follow up offline after upgrade' }),
        }),
      );
      expect(promptRes.status).toBe(200);
      const deadline = Date.now() + 3000;
      while (continuedTurns.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(continuedTurns).toEqual([
        { sessionId: oldestId, promptText: 'Follow up offline after upgrade', historyCount: 3 },
      ]);

      // Speech, plugins, session-order, folders, unread, and queue attachment refs all preserved
      expect(fs.existsSync(path.join(targetDir, 'speech', 'asr-plugin-configs.json'))).toBe(true);
      expect(fs.existsSync(path.join(targetDir, 'yuri-config', 'plugins.json'))).toBe(true);
      expect(fs.existsSync(path.join(targetDir, 'session-order.json'))).toBe(true);
      expect(fs.existsSync(path.join(targetDir, 'sessions-directories.json'))).toBe(true);
      expect(fs.readFileSync(path.join(targetDir, 'message-queue-attachments', 'obj_1'), 'utf8')).toBe('queued-attachment');
      expect(modelCallsDuringUpgrade).toBe(0);

      // Source originals are completely untouched
      expect(fs.readFileSync(path.join(fx.sources.yuriConfigDir!, 'settings.json'), 'utf8')).toBe(srcSettingsBefore);
      expect(Buffer.compare(fs.readFileSync(path.join(fx.sources.yuriConfigDir!, 'remote-hosts.sqlite')), srcRemoteBefore)).toBe(0);
    } finally {
      await server.stop();
    }
  });

  it('resumes from persisted pagination checkpoint after interruption, reconciles concurrent writes & deletes, and reuses stable mappings idempotently', async () => {
    const root = mkTmpDir('yuri-b01-resume-');
    const fx = await seedUpgradeFixture(root, { sessionCount: 650 });
    const targetDir = path.join(root, 'target-resume');
    const config = buildGatewayConfig({ dataDir: targetDir, runtime: 'desktop', devMode: false, opencodeMode: 'builtin' });

    const prep = await prepareLocalUpgrade(config, fx.sources, { headLimit: 20 });
    expect(prep.active).toBe(true);
    expect(prep.needsBackfill).toBe(true);

    // Interrupt backfill after 1 page (pageSize 100)
    const ac = new AbortController();
    let pagesProcessed = 0;
    const interrupted = await runLocalUpgradeBackfill(config, fx.sources, {
      pageSize: 100,
      signal: ac.signal,
      onPageCommitted: () => {
        pagesProcessed += 1;
        if (pagesProcessed >= 1) ac.abort();
      },
    });
    expect(interrupted.completed).toBe(false);
    expect(interrupted.aborted).toBe(true);

    const midStatus = await getLocalUpgradeStatus(targetDir);
    expect(midStatus.state).toBe('in_progress');
    expect(midStatus.mappedSessions).toBeGreaterThanOrEqual(100);
    expect(midStatus.mappedSessions).toBeLessThan(650);

    // Capture canonical ID for ses_00000 before restart to prove mapping stability
    const upgBefore = await openSqliteDb(path.join(targetDir, 'local-upgrade.sqlite'), { readonly: true });
    const canonicalBefore = upgBefore
      .prepare("SELECT canonical_id FROM local_upgrade_entity_map WHERE entity_kind = 'session' AND native_id = 'ses_00000'")
      .get<{ canonical_id: string }>()?.canonical_id;
    upgBefore.close();
    expect(canonicalBefore).toBeTruthy();

    // Mutate source engine DB during the outage: insert 1 brand-new session and delete 1 already-mapped session!
    const ocDb = await openSqliteDb(fx.openCodeDbPath);
    const now = Date.now();
    ocDb
      .prepare(
        `INSERT INTO session_v2 (id, project_id, directory, title, time_created, time_updated)
         VALUES ('ses_new_during_scan', 'oc_proj_alpha', ?, 'Created Mid Scan', ?, ?)`,
      )
      .run(fx.projectDirA, now, now + 10_000);
    ocDb.prepare("DELETE FROM session_v2 WHERE id = 'ses_00001'").run();
    ocDb.close();

    // Resume after restart
    const resumed = await runLocalUpgradeBackfill(config, fx.sources, { pageSize: 100 });
    expect(resumed.completed).toBe(true);
    expect(resumed.verifiedSessions).toBe(650); // 650 - 1 deleted + 1 inserted = 650 live sessions

    const afterStatus = await getLocalUpgradeStatus(targetDir);
    expect(afterStatus.state).toBe('completed');
    expect(afterStatus.verifiedSessions).toBe(650);

    // Verify new session captured, deleted session marked deleted_at, and canonical_id reused without duplicates
    const upgAfter = await openSqliteDb(path.join(targetDir, 'local-upgrade.sqlite'), { readonly: true });
    try {
      const canonicalAfter = upgAfter
        .prepare("SELECT canonical_id FROM local_upgrade_entity_map WHERE entity_kind = 'session' AND native_id = 'ses_00000'")
        .get<{ canonical_id: string }>()?.canonical_id;
      expect(canonicalAfter).toBe(canonicalBefore);

      const newRow = upgAfter
        .prepare("SELECT deleted_at FROM local_upgrade_entity_map WHERE entity_kind = 'session' AND native_id = 'ses_new_during_scan'")
        .get<{ deleted_at: number | null }>();
      expect(newRow).toEqual({ deleted_at: null });

      const deletedRow = upgAfter
        .prepare("SELECT deleted_at FROM local_upgrade_entity_map WHERE entity_kind = 'session' AND native_id = 'ses_00001'")
        .get<{ deleted_at: number | null }>();
      expect(deletedRow?.deleted_at).toBeGreaterThan(0);
    } finally {
      upgAfter.close();
    }

    // Repeated upgrade is strictly idempotent and reuses existing checkpoint
    const repeatPrep = await prepareLocalUpgrade(config, fx.sources);
    expect(repeatPrep.needsBackfill).toBe(false);
  });

  it('never writes an empty DB on corrupt source failure, retries only failed sources, and prioritizes existing NSH data', async () => {
    const root = mkTmpDir('yuri-b01-fault-');
    const fx = await seedUpgradeFixture(root, { sessionCount: 30 });
    const targetDir = path.join(root, 'target-fault');
    fs.mkdirSync(path.join(targetDir, 'speech'), { recursive: true });

    // Pre-populate NSH data that MUST NOT be overwritten
    fs.writeFileSync(
      path.join(targetDir, 'settings.json'),
      JSON.stringify({
        defaultModel: 'anthropic/claude-nsh-current',
        projects: [{ id: 'nsh_existing', path: fx.projectDirA, label: 'My NSH Alpha' }],
      }),
    );
    fs.writeFileSync(path.join(targetDir, 'speech', 'settings.json'), JSON.stringify({ voiceProvider: 'volcengine', dictationEnabled: false }));

    // Corrupt assistants.sqlite in legacy source
    const legacyAsstPath = path.join(fx.sources.yuriConfigDir!, 'assistants.sqlite');
    const backupAsst = fs.readFileSync(legacyAsstPath);
    fs.writeFileSync(legacyAsstPath, 'corrupted-not-sqlite-bytes'.repeat(30));

    const config = buildGatewayConfig({ dataDir: targetDir, runtime: 'desktop', devMode: false, opencodeMode: 'builtin' });
    const first = await prepareLocalUpgrade(config, fx.sources);
    expect(first.active).toBe(true);
    expect(first.failedSources.some((k) => k.startsWith('assistants'))).toBe(true);

    // Failed source MUST NOT create an empty destination assistants.sqlite!
    expect(fs.existsSync(config.assistantsDbPath)).toBe(false);

    // Pre-existing NSH settings & speech were preserved (priority to current NSH data), while missing project B was merged additively
    const settingsAfter = JSON.parse(fs.readFileSync(config.settingsPath, 'utf8')) as {
      defaultModel: string;
      projects: Array<{ id: string; path: string; label?: string }>;
    };
    expect(settingsAfter.defaultModel).toBe('anthropic/claude-nsh-current');
    expect(settingsAfter.projects.find((p) => p.path === fx.projectDirA)?.label).toBe('My NSH Alpha');
    expect(settingsAfter.projects.some((p) => p.path === fx.projectDirB)).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(targetDir, 'speech', 'settings.json'), 'utf8')).dictationEnabled).toBe(false);

    // Repair assistants.sqlite and retry -> recovers only the failed source
    fs.writeFileSync(legacyAsstPath, backupAsst);
    const retry = await prepareLocalUpgrade(config, fx.sources);
    expect(retry.failedSources).toEqual([]);
    expect(fs.existsSync(config.assistantsDbPath)).toBe(true);
    const asstDb = await openSqliteDb(config.assistantsDbPath, { readonly: true });
    try {
      const row = asstDb.prepare("SELECT name FROM assistant_v2 WHERE assistant_id = 'asst_1'").get<{ name: string }>();
      expect(row?.name).toBe('Upgrade Bot');
    } finally {
      asstDb.close();
    }
  });

  it('S19 clean install: performs zero reads/writes of upgrade state in empty fresh dataDir with no legacy sources', async () => {
    const root = mkTmpDir('yuri-s19-clean-');
    const targetDir = path.join(root, 'fresh-empty');
    const config = buildGatewayConfig({ dataDir: targetDir, runtime: 'desktop', devMode: false, opencodeMode: 'builtin' });

    const res = await prepareLocalUpgrade(config, {
      legacyGatewayDataDir: path.join(root, 'missing-gw'),
      yuriConfigDir: path.join(root, 'missing-cfg'),
      electronAppDataDir: path.join(root, 'missing-el'),
      opencodeDataDir: path.join(root, 'missing-oc'),
    });
    expect(res.active).toBe(false);
    expect(res.skippedReason).toBe('no-legacy-sources');
    expect(fs.existsSync(path.join(targetDir, 'local-upgrade.sqlite'))).toBe(false);
  });
});
