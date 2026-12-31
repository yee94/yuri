import path from 'node:path';
import { openSqliteDb, type SqliteDb } from '../../../core/sqlite.ts';
import type { FolioRange, FolioVector, SwarmSyncPolicySnapshot, SwarmSyncScopeState } from './types.ts';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS monitor_sync_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  hosted_enabled INTEGER NOT NULL DEFAULT 0,
  hosted_confirmed INTEGER NOT NULL DEFAULT 0,
  allow_relay_transit INTEGER NOT NULL DEFAULT 1,
  paused INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS monitor_scope_sync (
  scope TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  last_synced_at INTEGER,
  reason TEXT,
  gaps_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS monitor_hosted_sync (
  scope TEXT PRIMARY KEY,
  checkpoint_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  vector_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS monitor_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export interface PersistedHostedSyncState {
  readonly scope: string;
  readonly checkpointId: string;
  readonly revision: number;
  readonly vector: FolioVector;
  readonly updatedAt: number;
}

export interface PersistedScopeSyncRecord {
  readonly scope: string;
  readonly state: SwarmSyncScopeState;
  readonly lastSyncedAt?: number;
  readonly reason?: string;
  readonly gaps: readonly FolioRange[];
  readonly updatedAt: number;
}

export class MonitorStore {
  private readonly db: SqliteDb;
  private closed = false;

  private constructor(db: SqliteDb) {
    this.db = db;
  }

  static async open(dataDir: string): Promise<MonitorStore> {
    const dbPath = path.join(dataDir, 'swarm-monitor.sqlite');
    const db = await openSqliteDb(dbPath, {
      wal: true,
      foreignKeys: true,
      busyTimeoutMs: 5000,
    });
    db.exec(SCHEMA_SQL);
    return new MonitorStore(db);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new Error('MonitorStore is closed');
    }
  }

  loadPolicy(nowMs: number): SwarmSyncPolicySnapshot {
    this.ensureOpen();
    const row = this.db
      .prepare(
        'SELECT hosted_enabled, hosted_confirmed, allow_relay_transit, paused, updated_at FROM monitor_sync_policy WHERE id = 1',
      )
      .get<{
        hosted_enabled: number;
        hosted_confirmed: number;
        allow_relay_transit: number;
        paused: number;
        updated_at: number;
      }>();
    if (!row) {
      return {
        hostedEnabled: false,
        hostedConfirmed: false,
        allowRelayTransit: true,
        paused: false,
        updatedAt: nowMs,
      };
    }
    return {
      hostedEnabled: row.hosted_enabled === 1,
      hostedConfirmed: row.hosted_confirmed === 1,
      allowRelayTransit: row.allow_relay_transit === 1,
      paused: row.paused === 1,
      updatedAt: row.updated_at,
    };
  }

  savePolicy(policy: SwarmSyncPolicySnapshot): void {
    this.ensureOpen();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO monitor_sync_policy (id, hosted_enabled, hosted_confirmed, allow_relay_transit, paused, updated_at)
           VALUES (1, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             hosted_enabled = excluded.hosted_enabled,
             hosted_confirmed = excluded.hosted_confirmed,
             allow_relay_transit = excluded.allow_relay_transit,
             paused = excluded.paused,
             updated_at = excluded.updated_at`,
        )
        .run(
          policy.hostedEnabled ? 1 : 0,
          policy.hostedConfirmed ? 1 : 0,
          policy.allowRelayTransit ? 1 : 0,
          policy.paused ? 1 : 0,
          policy.updatedAt,
        );
    });
  }

  loadLastSyncedAt(): number | undefined {
    this.ensureOpen();
    const row = this.db
      .prepare('SELECT value FROM monitor_meta WHERE key = ?')
      .get<{ value: string }>('last_synced_at');
    if (!row) return undefined;
    const parsed = Number(row.value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }

  saveLastSyncedAt(ts: number): void {
    this.ensureOpen();
    this.db
      .prepare(
        `INSERT INTO monitor_meta (key, value) VALUES ('last_synced_at', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(String(ts));
  }

  loadScopeRecords(): Map<string, PersistedScopeSyncRecord> {
    this.ensureOpen();
    const rows = this.db
      .prepare('SELECT scope, state, last_synced_at, reason, gaps_json, updated_at FROM monitor_scope_sync')
      .all<{
        scope: string;
        state: SwarmSyncScopeState;
        last_synced_at: number | null;
        reason: string | null;
        gaps_json: string;
        updated_at: number;
      }>();

    const map = new Map<string, PersistedScopeSyncRecord>();
    for (const row of rows) {
      let gaps: FolioRange[] = [];
      try {
        const parsed = JSON.parse(row.gaps_json);
        if (Array.isArray(parsed)) gaps = parsed as FolioRange[];
      } catch {
        gaps = [];
      }
      map.set(row.scope, {
        scope: row.scope,
        state: row.state,
        ...(row.last_synced_at !== null ? { lastSyncedAt: row.last_synced_at } : {}),
        ...(row.reason !== null ? { reason: row.reason } : {}),
        gaps,
        updatedAt: row.updated_at,
      });
    }
    return map;
  }

  saveScopeRecord(record: PersistedScopeSyncRecord): void {
    this.ensureOpen();
    this.db
      .prepare(
        `INSERT INTO monitor_scope_sync (scope, state, last_synced_at, reason, gaps_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET
           state = excluded.state,
           last_synced_at = excluded.last_synced_at,
           reason = excluded.reason,
           gaps_json = excluded.gaps_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.scope,
        record.state,
        record.lastSyncedAt ?? null,
        record.reason ?? null,
        JSON.stringify(record.gaps),
        record.updatedAt,
      );
  }

  loadHostedSyncStates(): Map<string, PersistedHostedSyncState> {
    this.ensureOpen();
    const rows = this.db
      .prepare('SELECT scope, checkpoint_id, revision, vector_json, updated_at FROM monitor_hosted_sync')
      .all<{
        scope: string;
        checkpoint_id: string;
        revision: number;
        vector_json: string;
        updated_at: number;
      }>();

    const map = new Map<string, PersistedHostedSyncState>();
    for (const row of rows) {
      let vector: Record<string, number> = {};
      try {
        const parsed = JSON.parse(row.vector_json) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const clean: Record<string, number> = {};
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === 'number' && Number.isInteger(v) && v > 0) clean[k] = v;
          }
          vector = clean;
        }
      } catch {
        vector = {};
      }
      map.set(row.scope, {
        scope: row.scope,
        checkpointId: row.checkpoint_id,
        revision: row.revision,
        vector,
        updatedAt: row.updated_at,
      });
    }
    return map;
  }

  saveHostedSyncState(state: PersistedHostedSyncState): void {
    this.ensureOpen();
    this.db
      .prepare(
        `INSERT INTO monitor_hosted_sync (scope, checkpoint_id, revision, vector_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET
           checkpoint_id = excluded.checkpoint_id,
           revision = excluded.revision,
           vector_json = excluded.vector_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        state.scope,
        state.checkpointId,
        state.revision,
        JSON.stringify(state.vector),
        state.updatedAt,
      );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
