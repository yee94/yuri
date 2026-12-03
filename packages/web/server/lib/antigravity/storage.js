import { closeSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SUMMARY_PAGE_SIZE = 20;
const PAGE_TURNS = 12;
const PAGE_BYTES = 768 * 1024;

export function openAntigravityStorage(dbPath) {
  const Database = require('better-sqlite3');
  if (dbPath !== ':memory:') closeSync(openSync(dbPath, 'a', 0o600));
  const db = new Database(dbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        native_id TEXT NOT NULL,
        directory TEXT NOT NULL,
        title TEXT NOT NULL,
        title_source TEXT NOT NULL,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL,
        changed_at INTEGER NOT NULL,
        phase TEXT NOT NULL DEFAULT 'idle',
        error TEXT,
        stop_reason TEXT,
        owner TEXT,
        owner_pid INTEGER,
        last_owner TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_by_directory ON sessions(directory, updated DESC, id DESC);
      CREATE INDEX IF NOT EXISTS active_sessions ON sessions(owner_pid) WHERE owner_pid IS NOT NULL;
      CREATE TABLE IF NOT EXISTS turns (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        blocks TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'running',
        UNIQUE(session_id, id)
      );
      CREATE INDEX IF NOT EXISTS turns_by_session ON turns(session_id, seq DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS running_turn ON turns(session_id) WHERE status = 'running';
    `);
    db.transaction(() => {
      const sessionColumns = new Set(db.pragma('table_info(sessions)').map((column) => column.name));
      const turnColumns = new Set(db.pragma('table_info(turns)').map((column) => column.name));
      if (!sessionColumns.has('commands')) {
        db.exec("ALTER TABLE sessions ADD COLUMN commands TEXT NOT NULL DEFAULT '[]'");
      }
      if (!sessionColumns.has('models')) db.exec('ALTER TABLE sessions ADD COLUMN models TEXT');
      if (!sessionColumns.has('model_id')) db.exec('ALTER TABLE sessions ADD COLUMN model_id TEXT');
      if (!turnColumns.has('mode')) {
        db.exec("ALTER TABLE turns ADD COLUMN mode TEXT NOT NULL DEFAULT 'prompt'");
      }
      if (!turnColumns.has('model_id')) db.exec('ALTER TABLE turns ADD COLUMN model_id TEXT');
      if (!turnColumns.has('created')) db.exec('ALTER TABLE turns ADD COLUMN created INTEGER');
      if (!turnColumns.has('completed')) db.exec('ALTER TABLE turns ADD COLUMN completed INTEGER');
    }).immediate();
    const get = db.prepare('SELECT * FROM sessions WHERE id = ?');
    const insert = db.prepare(`
      INSERT INTO sessions(id, native_id, directory, title, title_source, created, updated, changed_at, last_owner, commands, models, model_id)
      VALUES (@id, @nativeId, @directory, @title, @titleSource, @now, @now, @now, @owner, @commands, @models, @modelId)
    `);
    const list = db.prepare(`
      SELECT * FROM (
        SELECT sessions.*, ROW_NUMBER() OVER (PARTITION BY directory ORDER BY updated DESC, id DESC) AS rank
        FROM sessions
      ) WHERE rank <= ${SUMMARY_PAGE_SIZE + 1} ORDER BY updated DESC, id DESC
    `);
    const listDirectory = db.prepare(`
      SELECT * FROM sessions WHERE directory = ? ORDER BY updated DESC, id DESC LIMIT ${SUMMARY_PAGE_SIZE + 1}
    `);
    const listDirectoryBefore = db.prepare(`
      SELECT * FROM sessions WHERE directory = ? AND (updated, id) < (?, ?)
      ORDER BY updated DESC, id DESC LIMIT ${SUMMARY_PAGE_SIZE + 1}
    `);
    const getActive = db.prepare('SELECT id, owner, owner_pid, phase FROM sessions WHERE owner_pid IS NOT NULL');
    const getActiveInDirectory = db.prepare('SELECT id, owner, owner_pid, phase FROM sessions WHERE directory = ? AND owner_pid IS NOT NULL');
    const getTurn = db.prepare('SELECT prompt, mode FROM turns WHERE session_id = ? AND id = ?');
    const getRunningMode = db.prepare("SELECT mode FROM turns WHERE session_id = ? AND status = 'running'").pluck();
    const setCommands = db.prepare('UPDATE sessions SET commands = @commands WHERE id = @id AND commands <> @commands');
    const claimModel = db.prepare(`
      UPDATE sessions SET owner = @owner, owner_pid = @pid, last_owner = @owner WHERE id = @id AND owner IS NULL
    `);
    const commitModel = db.prepare(`
      UPDATE sessions SET models = ?, model_id = ?, owner = NULL, owner_pid = NULL WHERE id = ? AND owner = ?
    `);
    const releaseModel = db.prepare('UPDATE sessions SET owner = NULL, owner_pid = NULL WHERE id = ? AND owner = ?');
    const setModels = db.prepare('UPDATE sessions SET models = @models WHERE id = @id AND owner = @owner AND models IS NOT @models');
    const insertTurn = db.prepare('INSERT INTO turns(session_id, id, prompt, mode, blocks, created) VALUES (?, ?, ?, ?, ?, ?)');
    const setTurnModel = db.prepare("UPDATE turns SET model_id = ? WHERE session_id = ? AND status = 'running'");
    const setRunning = db.prepare(`
      UPDATE sessions SET phase = 'running', owner = @owner, owner_pid = @pid,
        last_owner = CASE WHEN @mode = 'prompt' THEN @owner ELSE last_owner END,
        updated = @now, changed_at = @now, error = NULL, stop_reason = NULL WHERE id = @id
    `);
    const setStopping = db.prepare("UPDATE sessions SET phase = 'stopping' WHERE id = ? AND owner = ? AND phase = 'running'");
    const setBlocks = db.prepare("UPDATE turns SET blocks = ? WHERE session_id = ? AND status = 'running'");
    const settleTurn = db.prepare("UPDATE turns SET status = ?, completed = ? WHERE session_id = ? AND status = 'running'");
    const setSettled = db.prepare(`
      UPDATE sessions SET phase = @phase, error = @error, stop_reason = @stopReason, updated = @now, changed_at = @now,
        owner = NULL, owner_pid = NULL WHERE id = @id AND owner = @owner
    `);
    const setTitle = db.prepare(`
      UPDATE sessions SET title = @title, title_source = @source,
        updated = CASE WHEN title <> @title THEN @now ELSE updated END WHERE id = @id
        AND (@source = 'local' OR title_source <> 'local')
        AND (@source <> 'prompt' OR title_source = 'default')
        AND (@source <> 'agent' OR last_owner = @owner)
        AND (title <> @title OR title_source <> @source)
    `);
    const remove = db.prepare('DELETE FROM sessions WHERE id = ? AND owner IS NULL');
    const hasCursor = db.prepare('SELECT 1 FROM turns WHERE session_id = ? AND seq = ?');
    const listTurns = db.prepare(`
      SELECT seq, id, prompt, blocks, status, mode, model_id, created, completed FROM (
        SELECT *,
          SUM(length(CAST(prompt AS BLOB)) + length(CAST(blocks AS BLOB))) OVER (ORDER BY seq DESC) AS bytes,
          ROW_NUMBER() OVER (ORDER BY seq DESC) AS rank
        FROM (SELECT seq, id, prompt, blocks, status, mode, model_id, created, completed FROM turns
              WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?)
      ) WHERE bytes <= ? OR rank = 1 ORDER BY seq DESC
    `);
    const hasOlder = db.prepare('SELECT 1 FROM turns WHERE session_id = ? AND seq < ? LIMIT 1');

    return {
      insert: ({ commands, models, ...fields }) => insert.run({
        ...fields, commands: JSON.stringify(commands), models: models && JSON.stringify(models),
      }),
      get: (id) => get.get(id),
      list: () => list.all(),
      listDirectoryPage(directory, cursor) {
        const rows = cursor ? listDirectoryBefore.all(directory, cursor.updated, cursor.id) : listDirectory.all(directory);
        const hasMore = rows.length > SUMMARY_PAGE_SIZE;
        return { rows: hasMore ? rows.slice(0, SUMMARY_PAGE_SIZE) : rows, hasMore };
      },
      getActive: (directory) => directory === undefined ? getActive.all() : getActiveInDirectory.all(directory),
      getTurn: (id, messageId) => getTurn.get(id, messageId),
      getRunningMode: (id) => getRunningMode.get(id),
      setCommands: (id, commands) => setCommands.run({ id, commands: JSON.stringify(commands) }).changes > 0,
      claimModel: db.transaction((id, owner) => {
        const row = get.get(id);
        if (!row) return 'missing';
        if (!claimModel.run({ id, owner, pid: process.pid }).changes) return 'busy';
        return row;
      }).immediate,
      commitModel: (id, owner, models, modelId) => commitModel.run(JSON.stringify(models), modelId, id, owner).changes > 0,
      releaseModel: (id, owner) => releaseModel.run(id, owner),
      setModels: (id, owner, models) => setModels.run({ id, owner, models: JSON.stringify(models) }).changes > 0,
      setTurnModel: (id, modelId) => setTurnModel.run(modelId, id),
      begin: db.transaction(({ id, messageId, text, title, mode, blocks, now, owner }) => {
        const row = get.get(id);
        if (!row) return 'missing';
        const existing = getTurn.get(id, messageId);
        if (existing) return existing.prompt === text && existing.mode === mode ? 'duplicate' : 'conflict';
        if (row.owner) return 'busy';
        insertTurn.run(id, messageId, text, mode, JSON.stringify(blocks), now);
        setRunning.run({ owner, pid: process.pid, now, id, mode });
        if (title) setTitle.run({ id, title, source: 'prompt', now, owner });
        return row;
      }).immediate,
      setStopping: (id, owner) => setStopping.run(id, owner),
      writeBlocks: (id, blocks) => setBlocks.run(JSON.stringify(blocks), id),
      settle: db.transaction(({ id, owner, blocks, status, ...session }) => {
        if (!setSettled.run({ id, owner, ...session }).changes) return false;
        if (blocks) setBlocks.run(JSON.stringify(blocks), id);
        settleTurn.run(status, session.now, id);
        return true;
      }).immediate,
      setTitle: db.transaction((fields) => {
        const previous = get.get(fields.id);
        return setTitle.run(fields).changes > 0 && previous?.title !== fields.title;
      }).immediate,
      remove: (id) => remove.run(id).changes > 0,
      page: (id, before) => {
        if (before !== undefined && !hasCursor.get(id, before)) return null;
        const rows = listTurns.all(id, before ?? Number.MAX_SAFE_INTEGER, PAGE_TURNS, PAGE_BYTES);
        const earliest = rows.at(-1)?.seq;
        return {
          turns: rows.reverse().map(({ seq, id, prompt, blocks, status, mode, model_id: modelId, created, completed }) => ({
            sequence: seq, id, prompt, blocks: JSON.parse(blocks), status, ...(mode === 'shell' ? { mode } : {}),
            ...(modelId ? { modelId } : {}), ...(created === null ? {} : { created }), ...(completed === null ? {} : { completed }),
          })),
          nextCursor: earliest !== undefined && hasOlder.get(id, earliest) ? earliest : null,
        };
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
