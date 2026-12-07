import fs from 'node:fs';
import path from 'node:path';
import { Effect } from 'effect';
import type { SqliteDb, SqliteManagerService } from '../../core/sqlite.ts';

/** Credential-bearing channel database: owner-only directory and file, secure delete. */
export const openPrivateDb = (
  sqlite: SqliteManagerService,
  directory: string,
): Effect.Effect<SqliteDb, Error> =>
  Effect.gen(function* () {
    // The private directory also protects the journal and WAL files.
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(directory, 0o700);
    const filename = path.join(directory, 'channel.sqlite');
    const db = yield* sqlite.open(filename);
    fs.chmodSync(filename, 0o600);
    db.exec('PRAGMA secure_delete = ON');
    return db;
  });
