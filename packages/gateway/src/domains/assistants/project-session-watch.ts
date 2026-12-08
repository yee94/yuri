import type { ContactDb } from './contact-store.ts';

/** Dynamic payloads (tool arguments, SDK rows, injected ports) are validated at runtime. */
type Loose = any;
// Project watches are owned by the contact and survive Host restarts. A review
// claim is never repeated after a crash: it may already have submitted a prompt.
const REVIEW_CLAIM_MS = 30 * 60_000;

export function createProjectSessionWatchStore(db: ContactDb, clock: Loose) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS assistant_project_watch (
      id TEXT PRIMARY KEY,
      assistant_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      directory TEXT NOT NULL,
      instructions TEXT NOT NULL,
      qa_model TEXT NOT NULL,
      fixer_model TEXT,
      reuse_source INTEGER NOT NULL,
      qa_session_id TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE (assistant_id, project_id)
    );
    CREATE INDEX IF NOT EXISTS assistant_project_watch_directory ON assistant_project_watch(directory);
    CREATE TABLE IF NOT EXISTS assistant_project_watch_delivery (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      watch_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      message_id TEXT,
      stage TEXT NOT NULL DEFAULT 'source',
      fix_count INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'queued',
      status TEXT NOT NULL DEFAULT 'complete',
      claimed_at INTEGER,
      UNIQUE (watch_id, source_id, source_message_id)
    );
    CREATE INDEX IF NOT EXISTS assistant_project_watch_delivery_state ON assistant_project_watch_delivery(watch_id, state, id);
    CREATE INDEX IF NOT EXISTS assistant_project_watch_worker ON assistant_project_watch_delivery(message_id);
  `);
  const remove = (watch: Loose) => {
    db.prepare(`UPDATE assistant_contact_watch SET resume_allowed=0 WHERE assistant_id=? AND message_id IN
      (SELECT message_id FROM assistant_project_watch_delivery WHERE watch_id=? AND state='waiting')`).run(watch.assistant_id, watch.id);
    db.prepare('DELETE FROM assistant_project_watch_delivery WHERE watch_id=?').run(watch.id);
    db.prepare('DELETE FROM assistant_project_watch WHERE id=?').run(watch.id);
  };
  const configuration = db.prepare('SELECT * FROM assistant_project_watch WHERE id=?');
  const hasConfiguration = db.prepare('SELECT 1 FROM assistant_project_watch LIMIT 1');
  const workerDelivery = db.prepare('SELECT id FROM assistant_project_watch_delivery WHERE message_id=?');
  return {
    configure: ({ id, assistantID, projectID, directory, instructions, qaModel, fixerModel, reuseSource, enabled }: Loose) => db.transaction(() => {
      const previous = db.prepare('SELECT * FROM assistant_project_watch WHERE assistant_id=? AND project_id=?').get(assistantID, projectID);
      const qa = qaModel ? JSON.stringify(qaModel) : null;
      const fixer = fixerModel ? JSON.stringify(fixerModel) : null;
      if (enabled && previous?.directory === directory && previous.instructions === instructions
        && previous.qa_model === qa && previous.fixer_model === fixer && Boolean(previous.reuse_source) === reuseSource) return;
      if (previous) remove(previous);
      if (!enabled) return;
      const qaSessionID = previous?.directory === directory ? previous.qa_session_id : null;
      db.prepare('INSERT INTO assistant_project_watch VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(id, assistantID, projectID, directory, instructions, qa, fixer, reuseSource ? 1 : 0, qaSessionID, clock());
    }),
    removeAssistant(assistantID: Loose) {
      for (const watch of db.prepare('SELECT id, assistant_id FROM assistant_project_watch WHERE assistant_id=?').all(assistantID)) remove(watch);
    },
    any: () => Boolean(hasConfiguration.get()),
    forDirectory: (directory: Loose) => db.prepare('SELECT * FROM assistant_project_watch WHERE directory=?').all(directory),
    configuration: (watchID: Loose) => configuration.get(watchID),
    isReviewing(job: Loose) {
      return Boolean(db.prepare("SELECT 1 FROM assistant_project_watch_delivery WHERE id=? AND watch_id=? AND stage=? AND fix_count=? AND state='reviewing'")
        .get(job.id, job.watch_id, job.stage, job.fix_count));
    },
    hasWorker(assistantID: Loose, sessionID: Loose) {
      return Boolean(db.prepare(`SELECT 1 FROM assistant_project_watch_delivery job JOIN assistant_project_watch watch ON watch.id=job.watch_id
        WHERE watch.assistant_id=? AND job.session_id=? AND job.state='waiting'`).get(assistantID, sessionID));
    },
    hasDelivery: (messageID: Loose) => Boolean(workerDelivery.get(messageID)),
    enqueue(watchID: Loose, sessionID: Loose, userMessageID: Loose, completedAt: Loose) {
      db.prepare(`INSERT OR IGNORE INTO assistant_project_watch_delivery(watch_id,source_id,source_message_id,session_id)
        SELECT id,?,?,? FROM assistant_project_watch WHERE id=? AND created_at<=?`)
        .run(sessionID, userMessageID, sessionID, watchID, completedAt);
    },
    claimQueued: () => db.transaction(() => {
      const now = clock();
      db.prepare("UPDATE assistant_project_watch_delivery SET state='done' WHERE state='reviewing' AND claimed_at<?").run(now - REVIEW_CLAIM_MS);
      const available = db.prepare(`SELECT job.* FROM assistant_project_watch_delivery job WHERE job.state='queued'
        AND NOT EXISTS (SELECT 1 FROM assistant_project_watch_delivery active WHERE active.watch_id=job.watch_id AND active.state IN ('reviewing','waiting'))
        AND job.id=(SELECT next.id FROM assistant_project_watch_delivery next WHERE next.watch_id=job.watch_id AND next.state='queued'
          ORDER BY (next.stage='source'), next.id LIMIT 1) ORDER BY job.id`).all();
      const claim = db.prepare("UPDATE assistant_project_watch_delivery SET state='reviewing', claimed_at=? WHERE id=?");
      for (const job of available) claim.run(now, job.id);
      return available;
    }),
    finishReview(job: Loose) {
      db.prepare("UPDATE assistant_project_watch_delivery SET state='done' WHERE id=? AND stage=? AND fix_count=? AND state='reviewing'")
        .run(job.id, job.stage, job.fix_count);
    },
    attachWorker(job: Loose, stage: Loose, sessionID: Loose, messageID: Loose) {
      const result = db.prepare(`UPDATE assistant_project_watch_delivery SET stage=?, session_id=?, message_id=?, state='waiting', fix_count=fix_count+?
        WHERE id=? AND watch_id=? AND stage=? AND fix_count=? AND state='reviewing'`)
        .run(stage, sessionID, messageID, stage === 'fix' ? 1 : 0, job.id, job.watch_id, job.stage, job.fix_count);
      if (!result.changes) return false;
      if (stage === 'qa' || stage === 'verify') db.prepare('UPDATE assistant_project_watch SET qa_session_id=? WHERE id=?').run(sessionID, job.watch_id);
      return true;
    },
    settleWorker(messageID: Loose, status: Loose, resume: Loose) {
      const job = workerDelivery.get(messageID);
      if (!job) return false;
      db.prepare("UPDATE assistant_project_watch_delivery SET state=?, status=? WHERE id=? AND state='waiting'")
        .run(resume ? 'queued' : 'done', status, job.id);
      return true;
    },
  };
}
