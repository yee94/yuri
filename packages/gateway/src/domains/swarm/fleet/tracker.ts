import type { SqliteDb } from '../../../core/sqlite.ts';
import type { FleetSkillCaller } from '../../gui-customization/fleet.ts';
import type { RemoteDelegationRecord } from '../../remote-delegation/types.ts';

export interface TrackedSwarmDelegation {
  readonly id: string;
  readonly remoteDelegationId: string;
  readonly deviceId: string;
  readonly instanceId: string;
  readonly hostId: string;
  readonly hostName: string;
  readonly hostAlias?: string;
  readonly parentKind: FleetSkillCaller['parentKind'];
  readonly parentId: string;
  readonly launchKey?: string;
  readonly lastRecord: RemoteDelegationRecord;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SwarmDelegationTracker {
  upsert(entry: TrackedSwarmDelegation): void;
  get(id: string): TrackedSwarmDelegation | undefined;
  findByLaunchKey(launchKey: string): TrackedSwarmDelegation | undefined;
  listForParent(parentKind: FleetSkillCaller['parentKind'], parentId: string, limit?: number): TrackedSwarmDelegation[];
}

interface TrackerRow {
  id: string;
  remote_delegation_id: string;
  device_id: string;
  instance_id: string;
  host_id: string;
  host_name: string;
  host_alias: string | null;
  parent_kind: string;
  parent_id: string;
  launch_key: string | null;
  last_record_json: string;
  created_at: number;
  updated_at: number;
}

function rowToEntry(row: TrackerRow): TrackedSwarmDelegation | undefined {
  try {
    const lastRecord = JSON.parse(row.last_record_json) as RemoteDelegationRecord;
    return {
      id: row.id,
      remoteDelegationId: row.remote_delegation_id,
      deviceId: row.device_id,
      instanceId: row.instance_id,
      hostId: row.host_id,
      hostName: row.host_name,
      ...(row.host_alias ? { hostAlias: row.host_alias } : {}),
      parentKind: row.parent_kind as FleetSkillCaller['parentKind'],
      parentId: row.parent_id,
      ...(row.launch_key ? { launchKey: row.launch_key } : {}),
      lastRecord,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  } catch {
    return undefined;
  }
}

export function createSwarmDelegationTracker(db?: SqliteDb): SwarmDelegationTracker {
  if (!db) {
    const byId = new Map<string, TrackedSwarmDelegation>();
    const byLaunchKey = new Map<string, string>();
    return {
      upsert(entry) {
        byId.set(entry.id, entry);
        if (entry.launchKey) byLaunchKey.set(entry.launchKey, entry.id);
      },
      get: (id) => byId.get(id),
      findByLaunchKey(launchKey) {
        const id = byLaunchKey.get(launchKey);
        return id ? byId.get(id) : undefined;
      },
      listForParent(parentKind, parentId, limit = 50) {
        return [...byId.values()]
          .filter((entry) => entry.parentKind === parentKind && entry.parentId === parentId)
          .sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt)
          .slice(0, Math.min(Math.max(limit, 1), 200));
      },
    };
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS swarm_fleet_delegations (
      id TEXT PRIMARY KEY,
      remote_delegation_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      host_name TEXT NOT NULL,
      host_alias TEXT,
      parent_kind TEXT NOT NULL,
      parent_id TEXT NOT NULL,
      launch_key TEXT UNIQUE,
      last_record_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_swarm_fleet_delegations_parent
      ON swarm_fleet_delegations(parent_kind, parent_id, created_at DESC);
  `);

  const upsertStmt = db.prepare(`
    INSERT INTO swarm_fleet_delegations (
      id, remote_delegation_id, device_id, instance_id, host_id, host_name, host_alias,
      parent_kind, parent_id, launch_key, last_record_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      host_name = excluded.host_name,
      host_alias = excluded.host_alias,
      last_record_json = excluded.last_record_json,
      updated_at = excluded.updated_at
  `);
  const getByIdStmt = db.prepare('SELECT * FROM swarm_fleet_delegations WHERE id = ?');
  const getByKeyStmt = db.prepare('SELECT * FROM swarm_fleet_delegations WHERE launch_key = ?');
  const listStmt = db.prepare(
    `SELECT * FROM swarm_fleet_delegations
     WHERE parent_kind = ? AND parent_id = ?
     ORDER BY created_at DESC, updated_at DESC
     LIMIT ?`,
  );

  return {
    upsert(entry) {
      upsertStmt.run(
        entry.id,
        entry.remoteDelegationId,
        entry.deviceId,
        entry.instanceId,
        entry.hostId,
        entry.hostName,
        entry.hostAlias ?? null,
        entry.parentKind,
        entry.parentId,
        entry.launchKey ?? null,
        JSON.stringify(entry.lastRecord),
        entry.createdAt,
        entry.updatedAt,
      );
    },
    get(id) {
      const row = getByIdStmt.get<TrackerRow>(id);
      return row ? rowToEntry(row) : undefined;
    },
    findByLaunchKey(launchKey) {
      const row = getByKeyStmt.get<TrackerRow>(launchKey);
      return row ? rowToEntry(row) : undefined;
    },
    listForParent(parentKind, parentId, limit = 50) {
      const capped = Math.min(Math.max(Math.trunc(limit) || 50, 1), 200);
      return listStmt
        .all<TrackerRow>(parentKind, parentId, capped)
        .map(rowToEntry)
        .filter((entry): entry is TrackedSwarmDelegation => entry !== undefined);
    },
  };
}
