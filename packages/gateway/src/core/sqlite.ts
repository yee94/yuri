import fs from 'node:fs';
import path from 'node:path';
import { Context, Effect, Layer } from 'effect';

export interface SqliteStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get<T = Record<string, unknown>>(...params: unknown[]): T | undefined;
  all<T = Record<string, unknown>>(...params: unknown[]): T[];
  iterate<T = Record<string, unknown>>(...params: unknown[]): Iterable<T>;
}

export interface SqliteDb {
  readonly path: string;
  readonly engine: 'bun:sqlite' | 'node:sqlite';
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  transaction<T>(fn: () => T): T;
  close(): void;
}

export interface OpenSqliteOptions {
  readonly readonly?: boolean;
  readonly wal?: boolean;
  readonly foreignKeys?: boolean;
  readonly busyTimeoutMs?: number;
  readonly create?: boolean;
}

let cachedBunSqlite: (new (path: string, options?: Record<string, unknown>) => unknown) | null | undefined;
let cachedNodeSqlite: (new (path: string, options?: Record<string, unknown>) => unknown) | null | undefined;

async function loadBunSqlite(): Promise<(new (p: string, opts?: Record<string, unknown>) => unknown) | null> {
  if (cachedBunSqlite !== undefined) return cachedBunSqlite;
  if (typeof (globalThis as Record<string, unknown>).Bun === 'undefined') {
    cachedBunSqlite = null;
    return null;
  }
  try {
    const modName = 'bun:sqlite';
    const mod = (await import(/* @vite-ignore */ modName)) as { Database: new (p: string, o?: Record<string, unknown>) => unknown };
    cachedBunSqlite = mod.Database;
    return cachedBunSqlite;
  } catch {
    cachedBunSqlite = null;
    return null;
  }
}

async function loadNodeSqlite(): Promise<(new (p: string, opts?: Record<string, unknown>) => unknown) | null> {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  try {
    const modName = 'node:sqlite';
    const mod = (await import(/* @vite-ignore */ modName)) as { DatabaseSync: new (p: string, o?: Record<string, unknown>) => unknown };
    cachedNodeSqlite = mod.DatabaseSync;
    return cachedNodeSqlite;
  } catch {
    cachedNodeSqlite = null;
    return null;
  }
}

const MAX_PREPARED_STATEMENTS = 512;
const NON_DDL_SQL_RE = /^\s*(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA)\b/i;

function wrapRawDb(raw: Record<string, unknown>, dbPath: string, engine: 'bun:sqlite' | 'node:sqlite'): SqliteDb {
  const stmtCache = new Map<string, SqliteStatement>();
  const liveRawStmts = new Set<Record<string, unknown>>();

  const execFn = (sql: string) => {
    if (!NON_DDL_SQL_RE.test(sql)) {
      stmtCache.clear();
    }
    if (typeof raw.exec === 'function') {
      (raw.exec as (s: string) => void)(sql);
    } else if (typeof raw.run === 'function') {
      (raw.run as (s: string) => void)(sql);
    }
  };

  const prepareFn = (sql: string): SqliteStatement => {
    const cached = stmtCache.get(sql);
    if (cached) return cached;
    const stmt = (raw.prepare as (s: string) => Record<string, unknown>)(sql);
    if (typeof stmt.finalize === 'function') {
      liveRawStmts.add(stmt);
    }
    const wrapped: SqliteStatement = {
      run(...params: unknown[]) {
        const res = (stmt.run as (...p: unknown[]) => Record<string, unknown>)(...params);
        return {
          changes: Number(res?.changes ?? 0),
          lastInsertRowid: (res?.lastInsertRowid ?? 0) as number | bigint,
        };
      },
      get<T = Record<string, unknown>>(...params: unknown[]): T | undefined {
        const row = (stmt.get as (...p: unknown[]) => T | null | undefined)(...params);
        return row === null ? undefined : row;
      },
      all<T = Record<string, unknown>>(...params: unknown[]): T[] {
        return (stmt.all as (...p: unknown[]) => T[])(...params) ?? [];
      },
      iterate<T = Record<string, unknown>>(...params: unknown[]): Iterable<T> {
        return (stmt.iterate as (...p: unknown[]) => Iterable<T>)(...params);
      },
    };
    if (stmtCache.size >= MAX_PREPARED_STATEMENTS) {
      const oldest = stmtCache.keys().next().value;
      if (oldest !== undefined) stmtCache.delete(oldest);
    }
    stmtCache.set(sql, wrapped);
    return wrapped;
  };

  let closed = false;
  let txDepth = 0;
  return {
    path: dbPath,
    engine,
    exec: execFn,
    prepare: prepareFn,
    transaction<T>(fn: () => T): T {
      const isNested = txDepth > 0;
      const savepoint = `sp_${txDepth + 1}`;
      execFn(isNested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
      txDepth += 1;
      try {
        const result = fn();
        txDepth -= 1;
        execFn(isNested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
        return result;
      } catch (err) {
        txDepth -= 1;
        try {
          if (isNested) {
            execFn(`ROLLBACK TO SAVEPOINT ${savepoint}`);
            execFn(`RELEASE SAVEPOINT ${savepoint}`);
          } else {
            execFn('ROLLBACK');
          }
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      stmtCache.clear();
      for (const stmt of liveRawStmts) {
        try {
          (stmt.finalize as () => void)();
        } catch {
          // ignore finalize error
        }
      }
      liveRawStmts.clear();
      try {
        (raw.close as () => void)();
      } catch {
        // ignore close error
      }
    },
  };
}

export async function openSqliteDb(dbPath: string, options: OpenSqliteOptions = {}): Promise<SqliteDb> {
  const readonly = options.readonly ?? false;
  if (!readonly && dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const BunDatabase = await loadBunSqlite();
  let db: SqliteDb;

  if (BunDatabase) {
    const raw = new BunDatabase(dbPath, {
      readonly,
      ...(readonly ? {} : { readwrite: true }),
      create: options.create ?? !readonly,
      strict: false,
    }) as Record<string, unknown>;
    db = wrapRawDb(raw, dbPath, 'bun:sqlite');
  } else {
    const NodeDatabase = await loadNodeSqlite();
    if (!NodeDatabase) {
      throw new Error('Neither bun:sqlite nor node:sqlite is available in this runtime');
    }
    const raw = new NodeDatabase(dbPath, { readOnly: readonly }) as Record<string, unknown>;
    db = wrapRawDb(raw, dbPath, 'node:sqlite');
  }

  const busyMs = options.busyTimeoutMs ?? 5000;
  try {
    db.exec(`PRAGMA busy_timeout = ${busyMs}`);
    db.exec('PRAGMA cache_size = -1000');
    if (dbPath !== ':memory:') {
      db.exec('PRAGMA mmap_size = 0');
    }
    if (!readonly && (options.wal ?? true) && dbPath !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA synchronous = NORMAL');
      db.exec('PRAGMA wal_autocheckpoint = 256');
      db.exec('PRAGMA journal_size_limit = 4194304');
    }
    if (options.foreignKeys ?? true) {
      db.exec('PRAGMA foreign_keys = ON');
    }
  } catch {
    // Some pragmas are no-ops on readonly or memory DBs
  }
  return db;
}

export interface SqliteManagerService {
  readonly open: (dbPath: string, options?: OpenSqliteOptions) => Effect.Effect<SqliteDb, Error>;
  readonly closeAll: () => Effect.Effect<void, never>;
  readonly activeCount: () => number;
}

export class SqliteManager extends Context.Service<SqliteManager, SqliteManagerService>()(
  '@yuriai/gateway/SqliteManager',
) {}

export const SqliteManagerLive = Layer.effect(
  SqliteManager,
  Effect.acquireRelease(
    Effect.sync(() => {
      const opened = new Map<string, SqliteDb>();
      const service: SqliteManagerService = {
        open: (dbPath, options = {}) =>
          Effect.tryPromise({
            try: async () => {
              const normalizedPath = dbPath === ':memory:' ? ':memory:' : path.resolve(dbPath);
              const key = `${normalizedPath}::${options.readonly ? 'ro' : 'rw'}`;
              if (normalizedPath !== ':memory:') {
                const existing = opened.get(key);
                if (existing) return existing;
              }
              const db = await openSqliteDb(normalizedPath, options);
              if (normalizedPath !== ':memory:') {
                opened.set(key, db);
              } else {
                opened.set(`:memory:${Math.random().toString(36).slice(2)}`, db);
              }
              return db;
            },
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          }),
        closeAll: () =>
          Effect.sync(() => {
            for (const db of opened.values()) {
              db.close();
            }
            opened.clear();
          }),
        activeCount: () => opened.size,
      };
      return { service, opened };
    }),
    ({ service }) => service.closeAll(),
  ).pipe(Effect.map(({ service }) => service)),
);
