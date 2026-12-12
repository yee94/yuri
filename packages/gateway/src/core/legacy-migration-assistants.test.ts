import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureAssistantSchema } from '../domains/assistants/schema.ts';
import { buildGatewayConfig, type GatewayConfigData } from './config.ts';
import { LEGACY_MIGRATION_VERSION, runLegacyMigration } from './legacy-migration.ts';
import { openSqliteDb, type SqliteDb } from './sqlite.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const MERGED_TABLES = [
  'assistant_v2',
  'assistant_topic',
  'assistant_turn',
  'assistant_session_history',
  'assistant_contact_message',
  'assistant_contact_part',
  'assistant_contact_watch',
  'assistant_contact_context_boundary',
  'assistant_contact_summary',
  'assistant_contact_generation',
  'assistant_contact_read_state',
  'assistant_contact_attachment',
  'assistant_project_watch',
  'assistant_project_watch_delivery',
  'assistant_scheduled_task',
  'assistant_scheduled_result',
  'assistant_share_operation',
  'assistant_memory',
];

async function withDb<T>(dbPath: string, work: (db: SqliteDb) => T): Promise<T> {
  const db = await openSqliteDb(dbPath);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

const insertAssistant = (db: SqliteDb, id: string, name: string, pinnedAt: number | null = null) =>
  db
    .prepare(
      `INSERT INTO assistant_v2(assistant_id,revision,enabled,name,default_prompt,provider_id,model_id,created_at,updated_at,pinned_at)
       VALUES (?,1,1,?,'','openai','model',1,1,?)`,
    )
    .run(id, name, pinnedAt);

const insertMessage = (db: SqliteDb, id: string, ordinal: number, text: string, status = 'complete') => {
  db.prepare(
    `INSERT INTO assistant_contact_message(message_id,assistant_id,role,turn_id,created_at,ordinal,status)
     VALUES (?,'asst_old','assistant','turn',1,?,?)`,
  ).run(id, ordinal, status);
  db.prepare('INSERT INTO assistant_contact_part(message_id,part_id,ordinal,part_json) VALUES (?,?,0,?)').run(
    id,
    'p0',
    JSON.stringify({ type: 'text', text }),
  );
};

async function setup(devMode = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-mig-asst-'));
  tempDirs.push(root);
  const sources = {
    yuriConfigDir: path.join(root, 'legacy'),
    electronAppDataDir: path.join(root, 'electron'),
    opencodeDataDir: path.join(root, 'opencode'),
  };
  fs.mkdirSync(path.join(sources.yuriConfigDir, 'prompt-attachments', 'aa'), { recursive: true });
  fs.writeFileSync(path.join(sources.yuriConfigDir, 'prompt-attachments', 'aa', 'one.png'), 'legacy-one');
  fs.writeFileSync(path.join(sources.yuriConfigDir, 'prompt-attachments', 'aa', 'two.png'), 'legacy-two');

  await withDb(path.join(sources.yuriConfigDir, 'assistants.sqlite'), (db) => {
    ensureAssistantSchema(db, 1);
    db.exec("UPDATE assistant_meta SET value='40' WHERE key='revision'");
    insertAssistant(db, 'asst_old', 'Legacy', 5);
    insertMessage(db, 'msg_1', 1, 'old hello');
    insertMessage(db, 'msg_2', 2, 'latest failure', 'error');
    db.exec(`
      INSERT INTO assistant_topic VALUES ('topic','asst_old','t',NULL,NULL,1,1,1,NULL);
      INSERT INTO assistant_turn VALUES ('turn','topic',1,'user','composer','[]',1,NULL,NULL,NULL,1);
      INSERT INTO assistant_session_history VALUES ('asst_old','ses',1,'/work',1);
      INSERT INTO assistant_contact_watch VALUES ('asst_old','ses','/work','busy',1,0,1,'msg_prompt',1);
      INSERT INTO assistant_contact_context_boundary VALUES ('asst_old',1,1,1);
      INSERT INTO assistant_contact_summary VALUES ('asst_old','summary',1,1,1,3,1);
      INSERT INTO assistant_contact_generation VALUES ('asst_old',3);
      INSERT INTO assistant_contact_read_state VALUES ('asst_old',1,'msg_1',3,1);
      INSERT INTO assistant_contact_attachment VALUES ('att','asst_old',3,'sha',1,'image/png',NULL,'aa/one.png','up',NULL,1);
      INSERT INTO assistant_project_watch VALUES ('watch','asst_old','prj','/work','review','{}',NULL,1,NULL,1);
      INSERT INTO assistant_project_watch_delivery(id,watch_id,source_id,source_message_id,session_id)
        VALUES (1,'watch','ses','msg_u','ses');
      INSERT INTO assistant_scheduled_task VALUES ('asst_old','prj','task',1);
      INSERT INTO assistant_scheduled_result VALUES ('asst_old','run','complete');
      INSERT INTO assistant_share_operation(operation_id,assistant_id,payload_hash,phase,state,created_at,updated_at)
        VALUES ('op','asst_old','hash','done','completed',1,1);
      INSERT INTO assistant_memory VALUES ('asst_old','k','v',1);
    `);
  });

  const config = buildGatewayConfig({
    dataDir: path.join(root, 'target'),
    devMode,
    runtime: 'desktop',
    opencodeMode: 'builtin',
  });
  fs.mkdirSync(config.dataDir, { recursive: true });
  return { config, sources };
}

const markerPath = (config: GatewayConfigData) => path.join(config.dataDir, '.yuri-legacy-migration-v1.json');

const writeMarker = (config: GatewayConfigData, version: number) =>
  fs.writeFileSync(markerPath(config), JSON.stringify({ version, summary: { assistantsMigrated: 0, auxFilesCopied: [] } }));

const readMarker = (config: GatewayConfigData) => JSON.parse(fs.readFileSync(markerPath(config), 'utf8'));

const counts = (config: GatewayConfigData) =>
  withDb(config.assistantsDbPath, (db) =>
    Object.fromEntries(
      MERGED_TABLES.map((table) => [table, db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get<{ n: number }>()!.n]),
    ),
  );

const expectedCounts = (overrides: Record<string, number> = {}) => ({
  ...Object.fromEntries(MERGED_TABLES.map((table) => [table, 1])),
  assistant_contact_message: 2,
  assistant_contact_part: 2,
  ...overrides,
});

const attachment = (config: GatewayConfigData, name: string) =>
  path.join(config.dataDir, 'prompt-attachments', 'aa', name);

describe('legacy assistant migration v4', () => {
  it('copies every assistant table and attachment on a fresh migration', async () => {
    const { config, sources } = await setup();
    const result = await runLegacyMigration(config, sources);

    expect(result.assistantsMigrated).toBe(1);
    expect(result.auxFilesCopied).toContain('prompt-attachments/');
    expect(await counts(config)).toEqual(expectedCounts());
    expect(fs.readFileSync(attachment(config, 'one.png'), 'utf8')).toBe('legacy-one');
    await withDb(config.assistantsDbPath, (db) => {
      expect(db.prepare("SELECT value FROM assistant_meta WHERE key='revision'").get()).toMatchObject({ value: '40' });
      expect(db.prepare('SELECT active, resume_allowed, message_id, remote_resume_pending FROM assistant_contact_watch').get())
        .toMatchObject({ active: 1, resume_allowed: 0, message_id: 'msg_prompt', remote_resume_pending: 1 });
    });
  });

  it.each([1, 2, 3])('backfills a v%i installation that only has the seeded default assistant', async (version) => {
    const { config, sources } = await setup();
    writeMarker(config, version);
    await withDb(config.assistantsDbPath, (db) => {
      ensureAssistantSchema(db, 1);
      insertAssistant(db, 'asst_seeded', 'Yuri', 9);
      db.exec("UPDATE assistant_meta SET value='2' WHERE key='revision'");
      db.exec(`INSERT INTO assistant_project_watch_delivery(id,watch_id,source_id,source_message_id,session_id)
        VALUES (1,'other','s','m','s')`);
    });
    fs.mkdirSync(path.dirname(attachment(config, 'one.png')), { recursive: true });
    fs.writeFileSync(attachment(config, 'one.png'), 'gateway-one');

    const result = await runLegacyMigration(config, sources);

    expect(result.assistantsMigrated).toBe(1);
    expect(await counts(config)).toEqual(expectedCounts({ assistant_v2: 2, assistant_project_watch_delivery: 2 }));
    expect(fs.readFileSync(attachment(config, 'one.png'), 'utf8')).toBe('gateway-one');
    expect(fs.readFileSync(attachment(config, 'two.png'), 'utf8')).toBe('legacy-two');
    await withDb(config.assistantsDbPath, (db) => {
      expect(db.prepare('SELECT assistant_id FROM assistant_v2 WHERE pinned_at IS NOT NULL').all())
        .toEqual([expect.objectContaining({ assistant_id: 'asst_seeded' })]);
      expect(db.prepare("SELECT value FROM assistant_meta WHERE key='revision'").get()).toMatchObject({ value: '41' });
    });
    expect(JSON.parse(fs.readFileSync(markerPath(config), 'utf8')).version).toBe(LEGACY_MIGRATION_VERSION);
    expect((await runLegacyMigration(config, sources)).skippedReason).toBe('already-migrated');
  });

  it('fills what v3 left out without overwriting newer gateway rows', async () => {
    const { config, sources } = await setup();
    writeMarker(config, 3);
    await withDb(config.assistantsDbPath, (db) => {
      ensureAssistantSchema(db, 1);
      insertAssistant(db, 'asst_old', 'Renamed in gateway');
      insertMessage(db, 'msg_1', 1, 'gateway copy');
      db.exec("INSERT INTO assistant_contact_read_state VALUES ('asst_old',9,'msg_9',0,9)");
    });

    expect((await runLegacyMigration(config, sources)).assistantsMigrated).toBe(0);
    expect(await counts(config)).toEqual(expectedCounts());
    await withDb(config.assistantsDbPath, (db) => {
      expect(db.prepare('SELECT name FROM assistant_v2').get()).toMatchObject({ name: 'Renamed in gateway' });
      expect(db.prepare('SELECT last_read_ordinal FROM assistant_contact_read_state').get())
        .toMatchObject({ last_read_ordinal: 9 });
      expect(db.prepare("SELECT part_json FROM assistant_contact_part WHERE message_id='msg_1'").get<{ part_json: string }>()!.part_json)
        .toContain('gateway copy');
    });
  });

  it('does not resurrect data of assistants reset or deleted in the gateway', async () => {
    for (const state of ['reset', 'deleted'] as const) {
      const { config, sources } = await setup();
      writeMarker(config, 3);
      await withDb(config.assistantsDbPath, (db) => {
        ensureAssistantSchema(db, 1);
        insertAssistant(db, 'asst_old', 'Legacy');
        if (state === 'reset') db.exec("INSERT INTO assistant_contact_generation VALUES ('asst_old',1)");
        else db.exec('UPDATE assistant_v2 SET tombstone_at=10');
      });

      await runLegacyMigration(config, sources);

      const after = await counts(config);
      expect(after.assistant_contact_message).toBe(0);
      expect(after.assistant_contact_part).toBe(0);
      expect(after.assistant_contact_summary).toBe(0);
      expect(after.assistant_memory).toBe(state === 'reset' ? 1 : 0);
    }
  });

  it('keeps the marker retryable when the assistant merge fails', async () => {
    const { config, sources } = await setup();
    writeMarker(config, 3);
    const legacyDb = path.join(sources.yuriConfigDir, 'assistants.sqlite');
    const saved = `${legacyDb}.saved`;
    fs.renameSync(legacyDb, saved);
    fs.writeFileSync(legacyDb, 'not a database'.repeat(100));

    await runLegacyMigration(config, sources);
    expect(JSON.parse(fs.readFileSync(markerPath(config), 'utf8')).version).toBe(3);

    fs.renameSync(saved, legacyDb);
    expect((await runLegacyMigration(config, sources)).assistantsMigrated).toBe(1);
    expect(JSON.parse(fs.readFileSync(markerPath(config), 'utf8')).version).toBe(LEGACY_MIGRATION_VERSION);
  });

  it.each([undefined, 3])('never touches assistants or attachments in devMode (marker %s)', async (version) => {
    const { config, sources } = await setup(true);
    if (version) writeMarker(config, version);

    const result = await runLegacyMigration(config, sources);

    expect(result.assistantsMigrated).toBe(0);
    expect(fs.existsSync(config.assistantsDbPath)).toBe(false);
    expect(fs.existsSync(path.join(config.dataDir, 'prompt-attachments'))).toBe(false);
  });

  it('removes superseded errors right after the merge and keeps the latest one', async () => {
    const { config, sources } = await setup();
    await withDb(path.join(sources.yuriConfigDir, 'assistants.sqlite'), (db) => {
      insertMessage(db, 'msg_0', 0, 'superseded failure', 'error');
    });

    await runLegacyMigration(config, sources);

    await withDb(config.assistantsDbPath, (db) => {
      for (const table of ['assistant_contact_message', 'assistant_contact_part']) {
        expect(db.prepare(`SELECT message_id FROM ${table} ORDER BY message_id`).all<{ message_id: string }>().map((r) => r.message_id))
          .toEqual(['msg_1', 'msg_2']);
      }
    });
  });

  it.each([undefined, 3])('retries only the attachments after a partial copy (marker %s)', async (version) => {
    const { config, sources } = await setup();
    if (version) writeMarker(config, version);
    const legacyThree = path.join(sources.yuriConfigDir, 'prompt-attachments', 'bb', 'three.png');
    fs.mkdirSync(path.dirname(legacyThree), { recursive: true });
    fs.writeFileSync(legacyThree, 'legacy-three');
    // A file where the directory belongs makes this part of the copy fail.
    const blocker = path.join(config.dataDir, 'prompt-attachments', 'bb');
    fs.mkdirSync(path.dirname(blocker), { recursive: true });
    fs.writeFileSync(blocker, '');

    await runLegacyMigration(config, sources);

    expect(readMarker(config)).toMatchObject({
      version: 3,
      summary: { assistantDbMerged: true, assistantAttachmentsCopied: false },
    });
    expect(await counts(config)).toEqual(expectedCounts());
    await withDb(config.assistantsDbPath, (db) => db.exec('DELETE FROM assistant_memory'));
    fs.rmSync(blocker);

    const retried = await runLegacyMigration(config, sources);

    // Summary counts are cumulative across attempts.
    expect(retried.assistantsMigrated).toBe(1);
    expect(fs.readFileSync(path.join(blocker, 'three.png'), 'utf8')).toBe('legacy-three');
    expect(await counts(config)).toEqual(expectedCounts({ assistant_memory: 0 }));
    expect(readMarker(config)).toMatchObject({
      version: LEGACY_MIGRATION_VERSION,
      summary: { assistantsMigrated: 1, assistantDbMerged: true, assistantAttachmentsCopied: true },
    });
  });

  it('migrates assistant data once a devMode data dir starts in production', async () => {
    const { config, sources } = await setup(true);
    const production = { ...config, devMode: false };

    await runLegacyMigration(config, sources);

    expect(readMarker(config)).toMatchObject({ version: 3, devMode: true, summary: { assistantDbMerged: false } });
    expect((await runLegacyMigration(config, sources)).skippedReason).toBe('already-migrated');

    expect((await runLegacyMigration(production, sources)).assistantsMigrated).toBe(1);
    expect(await counts(production)).toEqual(expectedCounts());
    expect(fs.readFileSync(attachment(production, 'two.png'), 'utf8')).toBe('legacy-two');
    expect(readMarker(production)).toMatchObject({ version: LEGACY_MIGRATION_VERSION, devMode: false });
    expect((await runLegacyMigration(config, sources)).skippedReason).toBe('already-migrated');
  });

  it('repairs a v4 marker that an earlier devMode run wrote without migrating', async () => {
    const { config, sources } = await setup();
    fs.writeFileSync(
      markerPath(config),
      JSON.stringify({ version: 4, devMode: true, summary: { assistantsMigrated: 0, auxFilesCopied: [] } }),
    );

    expect((await runLegacyMigration(config, sources)).assistantsMigrated).toBe(1);
    expect(await counts(config)).toEqual(expectedCounts());
    expect(readMarker(config)).toMatchObject({ version: LEGACY_MIGRATION_VERSION, devMode: false });
  });

  it('migrates WAL-mode assistants.sqlite without -wal/-shm sidecars under bun:sqlite', async () => {
    const bunCheck = spawnSync('bun', ['--version'], { encoding: 'utf8' });
    if (bunCheck.status !== 0) return;

    const { config, sources } = await setup();
    const legacyDbPath = path.join(sources.yuriConfigDir, 'assistants.sqlite');
    // Force WAL mode, checkpoint, and remove -wal/-shm sidecars just like cleanly-exited legacy Electron SQLite.
    await withDb(legacyDbPath, (db) => {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_checkpoint(TRUNCATE);');
    });
    fs.rmSync(`${legacyDbPath}-wal`, { force: true });
    fs.rmSync(`${legacyDbPath}-shm`, { force: true });
    const header = Buffer.alloc(32);
    const fd = fs.openSync(legacyDbPath, 'r');
    fs.readSync(fd, header, 0, 32, 0);
    fs.closeSync(fd);
    expect([header[18], header[19]]).toEqual([2, 2]);

    const coreDir = path.dirname(fileURLToPath(import.meta.url));
    const script = `
      import { buildGatewayConfig } from ${JSON.stringify(path.join(coreDir, 'config.ts'))};
      import { runLegacyMigration } from ${JSON.stringify(path.join(coreDir, 'legacy-migration.ts'))};
      const config = buildGatewayConfig({
        dataDir: ${JSON.stringify(config.dataDir)},
        devMode: false,
        runtime: 'desktop',
        opencodeMode: 'builtin',
      });
      const result = await runLegacyMigration(config, ${JSON.stringify(sources)});
      console.log(JSON.stringify(result));
    `;
    const proc = spawnSync('bun', ['-e', script], { encoding: 'utf8', env: { ...process.env, VITEST: '' } });
    expect(proc.status, proc.stderr).toBe(0);
    const parsed = JSON.parse(proc.stdout.trim()) as {
      ran: boolean;
      assistantsMigrated: number;
      assistantDbMerged: boolean;
    };
    expect(parsed).toMatchObject({ ran: true, assistantsMigrated: 1, assistantDbMerged: true });
    expect(await counts(config)).toEqual(expectedCounts());
    expect(readMarker(config)).toMatchObject({ version: LEGACY_MIGRATION_VERSION, devMode: false });
  });

  it('backfills electronAppDataDir assistants on v5 upgrade without resurrecting already-merged yuriConfigDir rows', async () => {
    const { config, sources } = await setup();
    // Simulate a v5 install that already merged yuriConfigDir and later deleted assistant_memory.
    await runLegacyMigration(config, sources);
    await withDb(config.assistantsDbPath, (db) => db.exec('DELETE FROM assistant_memory'));
    fs.writeFileSync(
      markerPath(config),
      JSON.stringify({
        version: 5,
        devMode: false,
        summary: {
          ran: true,
          assistantsMigrated: 1,
          auxFilesCopied: [],
          assistantDbMerged: true,
          assistantAttachmentsCopied: true,
          remoteHostsMigrated: true,
        },
      }),
    );

    // Populate a distinct assistant only present in electronAppDataDir.
    fs.mkdirSync(sources.electronAppDataDir, { recursive: true });
    await withDb(path.join(sources.electronAppDataDir, 'assistants.sqlite'), (db) => {
      ensureAssistantSchema(db, 1);
      insertAssistant(db, 'asst_electron', 'Electron Only');
    });

    const upgraded = await runLegacyMigration(config, sources);
    expect(upgraded.ran).toBe(true);
    expect(upgraded.assistantsMigrated).toBe(2);
    expect(await counts(config)).toEqual(expectedCounts({ assistant_v2: 2, assistant_memory: 0 }));
    expect(readMarker(config)).toMatchObject({ version: LEGACY_MIGRATION_VERSION });
    expect((await runLegacyMigration(config, sources)).skippedReason).toBe('already-migrated');
  });

  it('prefers the fresher legacy source when both yuriConfigDir and electronAppDataDir have assistants', async () => {
    const { config, sources } = await setup();
    fs.mkdirSync(sources.electronAppDataDir, { recursive: true });
    await withDb(path.join(sources.electronAppDataDir, 'assistants.sqlite'), (db) => {
      ensureAssistantSchema(db, 1);
      db.prepare(
        `INSERT INTO assistant_v2(assistant_id,revision,enabled,name,default_prompt,provider_id,model_id,created_at,updated_at)
         VALUES ('asst_old',2,1,'Newer Electron Name','','openai','model',1,5000)`,
      ).run();
      insertAssistant(db, 'asst_only_electron', 'Electron Extra');
    });

    const result = await runLegacyMigration(config, sources);
    expect(result.assistantsMigrated).toBe(2);
    await withDb(config.assistantsDbPath, (db) => {
      expect(db.prepare("SELECT name FROM assistant_v2 WHERE assistant_id='asst_old'").get()).toEqual({
        name: 'Newer Electron Name',
      });
      expect(db.prepare("SELECT name FROM assistant_v2 WHERE assistant_id='asst_only_electron'").get()).toEqual({
        name: 'Electron Extra',
      });
    });
  });

  it('backfills missing assistant-workspaces, channels, and weixin on marker upgrade without overwriting existing files', async () => {
    const { config, sources } = await setup();
    writeMarker(config, 3);
    fs.mkdirSync(path.join(sources.yuriConfigDir, 'assistant-workspaces', 'asst_old'), { recursive: true });
    fs.writeFileSync(path.join(sources.yuriConfigDir, 'assistant-workspaces', 'asst_old', 'notes.txt'), 'legacy-note');
    fs.writeFileSync(path.join(sources.yuriConfigDir, 'assistant-workspaces', 'asst_old', 'keep.txt'), 'legacy-keep');
    fs.mkdirSync(path.join(sources.yuriConfigDir, 'channels'), { recursive: true });
    fs.writeFileSync(path.join(sources.yuriConfigDir, 'channels', 'channel.sqlite'), 'legacy-channel');
    fs.mkdirSync(path.join(sources.yuriConfigDir, 'weixin'), { recursive: true });
    fs.writeFileSync(path.join(sources.yuriConfigDir, 'weixin', 'channel.sqlite'), 'legacy-weixin');

    // Pre-seed one workspace file in destination to verify additive-only copy.
    fs.mkdirSync(path.join(config.dataDir, 'assistant-workspaces', 'asst_old'), { recursive: true });
    fs.writeFileSync(path.join(config.dataDir, 'assistant-workspaces', 'asst_old', 'keep.txt'), 'gateway-keep');

    const result = await runLegacyMigration(config, sources);
    expect(result.auxFilesCopied).toEqual(
      expect.arrayContaining(['assistant-workspaces/', 'channels/', 'weixin/']),
    );
    expect(fs.readFileSync(path.join(config.dataDir, 'assistant-workspaces', 'asst_old', 'notes.txt'), 'utf8')).toBe(
      'legacy-note',
    );
    expect(fs.readFileSync(path.join(config.dataDir, 'assistant-workspaces', 'asst_old', 'keep.txt'), 'utf8')).toBe(
      'gateway-keep',
    );
    expect(fs.readFileSync(path.join(config.dataDir, 'channels', 'channel.sqlite'), 'utf8')).toBe('legacy-channel');
    expect(fs.readFileSync(path.join(config.dataDir, 'weixin', 'channel.sqlite'), 'utf8')).toBe('legacy-weixin');
  });
});

describe('ensureAssistantSchema', () => {
  it('upgrades old tables additively and drops only superseded errors', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-asst-schema-'));
    tempDirs.push(root);
    await withDb(path.join(root, 'assistants.sqlite'), (db) => {
      db.exec(`
        CREATE TABLE assistant_contact_watch (
          assistant_id TEXT NOT NULL, session_id TEXT NOT NULL, directory TEXT, status TEXT NOT NULL,
          updated_at INTEGER NOT NULL, PRIMARY KEY (assistant_id, session_id)
        );
        INSERT INTO assistant_contact_watch VALUES ('a','busy',NULL,'busy',1), ('a','done',NULL,'complete',1);
        CREATE TABLE assistant_contact_context_boundary (
          assistant_id TEXT PRIMARY KEY, after_ordinal INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
      `);
      ensureAssistantSchema(db, 1);
      insertMessage(db, 'err_old', 1, 'superseded', 'error');
      insertMessage(db, 'ok', 2, 'ok');
      insertMessage(db, 'err_latest', 3, 'latest', 'error');
      ensureAssistantSchema(db, 2);

      for (const table of ['assistant_contact_message', 'assistant_contact_part']) {
        expect(db.prepare(`SELECT message_id FROM ${table} ORDER BY message_id`).all<{ message_id: string }>().map((r) => r.message_id))
          .toEqual(['err_latest', 'ok']);
      }
      expect(db.prepare('SELECT session_id, active, resume_allowed, remote_resume_pending, message_id FROM assistant_contact_watch ORDER BY session_id').all())
        .toEqual([
          expect.objectContaining({ session_id: 'busy', active: 1, resume_allowed: 1, remote_resume_pending: 0, message_id: null }),
          expect.objectContaining({ session_id: 'done', active: 0 }),
        ]);
      expect(db.prepare("SELECT 1 AS present FROM pragma_table_info('assistant_contact_context_boundary') WHERE name='assistant_after_ordinal'").get())
        .toBeTruthy();
    });
  });
});
