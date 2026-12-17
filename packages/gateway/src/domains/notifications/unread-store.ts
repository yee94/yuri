/** Durable attention, independent of notification delivery settings and client presence. */
import type { SqliteDb } from '../../core/sqlite.ts';
import { addColumn } from '../assistants/support.ts';

export interface UnreadSession {
  readonly scheduledTaskKey?: string;
  readonly directory: string;
  readonly unreadCount: number;
  readonly hasError: boolean;
  readonly manual: boolean;
  readonly revision: number;
}

export interface UnreadSnapshot {
  readonly revision: number;
  readonly sessions: Record<string, UnreadSession>;
}

interface Row {
  scheduledTaskKey?: string | null;
  id: string;
  directory: string;
  unreadCount: number;
  hasError: number;
  manual: number;
  revision: number;
  terminal: number;
  eventAt: number;
  sequence: number;
}

export function createUnreadStore(db: SqliteDb, onChanged: (revision: number) => void = () => {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS unread_meta (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO unread_meta VALUES (1, 0);
    CREATE TABLE IF NOT EXISTS session_unread (
      id TEXT PRIMARY KEY, directory TEXT NOT NULL DEFAULT '',
      unreadCount INTEGER NOT NULL DEFAULT 0, hasError INTEGER NOT NULL DEFAULT 0,
      manual INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
      terminal INTEGER NOT NULL DEFAULT 0, eventAt INTEGER NOT NULL DEFAULT 0,
      sequence INTEGER NOT NULL DEFAULT 0
    );
    UPDATE unread_meta
    SET revision = MAX(revision, COALESCE((SELECT MAX(revision) FROM session_unread), 0))
    WHERE id = 1;
  `);
  addColumn(db, 'session_unread', 'scheduledTaskKey', 'TEXT');
  const find = db.prepare('SELECT * FROM session_unread WHERE id = ?');
  const readRevision = db.prepare('SELECT revision FROM unread_meta WHERE id = 1');
  const revision = () => Number(readRevision.get<{ revision: number }>()!.revision);
  const bump = () => {
    db.prepare('UPDATE unread_meta SET revision = revision + 1 WHERE id = 1').run();
    return revision();
  };
  const write = db.prepare(`INSERT OR REPLACE INTO session_unread
    (id, directory, unreadCount, hasError, manual, revision, terminal, eventAt, sequence, scheduledTaskKey)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const current = (id: string): Row =>
    find.get<Row>(id) ?? { id, directory: '', unreadCount: 0, hasError: 0, manual: 0, revision: 0, terminal: 0, eventAt: 0, sequence: 0 };

  const commit = (decide: () => { row: Row; publish: boolean } | null) => {
    const published = db.transaction(() => {
      const next = decide();
      if (!next) return null;
      const { row } = next;
      if (next.publish) row.revision = bump();
      write.run(row.id, row.directory, row.unreadCount, row.hasError, row.manual, row.revision, row.terminal, row.eventAt, row.sequence, row.scheduledTaskKey ?? '');
      return next.publish ? row.revision : null;
    });
    if (published !== null) onChanged(published);
  };

  const snapshot = (): UnreadSnapshot =>
    db.transaction(() => ({
      revision: revision(),
      sessions: Object.fromEntries(
        db.prepare('SELECT * FROM session_unread').all<Row>().map((row) => [
          row.id,
          {
            directory: row.directory,
            ...(row.scheduledTaskKey ? { scheduledTaskKey: row.scheduledTaskKey } : {}),
            unreadCount: Number(row.unreadCount),
            hasError: Boolean(row.hasError),
            manual: Boolean(row.manual),
            revision: Number(row.revision),
          },
        ]),
      ),
    }));

  return {
    snapshot,
    backfillScheduledTasks(load: (sessionIds: readonly string[]) => ReadonlyMap<string, string>) {
      const pending = db.prepare('SELECT id FROM session_unread WHERE scheduledTaskKey IS NULL AND unreadCount > 0').all<{ id: string }>();
      if (!pending.length) return;
      const keys = load(pending.map(row => row.id));
      const update = db.prepare('UPDATE session_unread SET scheduledTaskKey = ? WHERE id = ? AND scheduledTaskKey IS NULL');
      db.transaction(() => {
        for (const { id } of pending) update.run(keys.get(id) ?? '', id);
      });
    },
    observe(input: { id: string; directory?: string; scheduledTaskKey?: string; kind: 'running' | 'complete' | 'error'; eventAt?: number; sequence?: number }) {
      const { id, directory = '', kind, eventAt = 0, sequence = 0 } = input;
      commit(() => {
        const existing = find.get<Row>(id);
        const before: Row = existing ?? { id, directory: '', unreadCount: 0, hasError: 0, manual: 0, revision: 0, terminal: 0, eventAt: 0, sequence: 0 };
        if (sequence && sequence <= before.sequence) return null;
        if (!sequence && eventAt && eventAt < before.eventAt) return null;
        const row: Row = {
          ...before,
          directory: directory || before.directory,
          scheduledTaskKey: input.scheduledTaskKey ?? before.scheduledTaskKey,
          eventAt: Math.max(eventAt, before.eventAt),
          sequence: Math.max(sequence, before.sequence),
        };
        if (kind === 'running') {
          row.terminal = 0;
          if (row.hasError) row.unreadCount = Math.max(0, row.unreadCount - 1);
          row.hasError = 0;
        } else if (!row.terminal) {
          row.terminal = 1;
          row.unreadCount += 1;
          if (kind === 'error') row.hasError = 1;
        }
        const reclassified = row.scheduledTaskKey !== before.scheduledTaskKey;
        const changed = reclassified ||
          !existing ||
          row.terminal !== before.terminal ||
          row.unreadCount !== before.unreadCount ||
          row.hasError !== before.hasError ||
          row.directory !== before.directory;
        if (!changed) return null;
        return { row, publish: (reclassified && row.unreadCount > 0) || row.unreadCount !== before.unreadCount || row.hasError !== before.hasError };
      });
    },
    mark(input: { id: string; directory?: string; unread: boolean; expectedRevision?: number }): UnreadSnapshot {
      const { id, directory = '', unread, expectedRevision } = input;
      commit(() => {
        const before = current(id);
        // Read only the exact state the client observed, never a newer completion or manual mark.
        if (!unread && (expectedRevision !== before.revision || before.unreadCount === 0)) return null;
        return {
          row: {
            ...before,
            directory: directory || before.directory,
            unreadCount: unread ? Math.max(1, before.unreadCount) : 0,
            hasError: unread ? before.hasError : 0,
            manual: unread ? 1 : 0,
          },
          publish: true,
        };
      });
      return snapshot();
    },
    remove(id: string) {
      const published = db.transaction(() =>
        db.prepare('DELETE FROM session_unread WHERE id = ?').run(id).changes ? bump() : null,
      );
      if (published !== null) onChanged(published);
    },
  };
}
