import crypto from 'node:crypto';
import type { SqliteDb } from '../../../core/sqlite.ts';
import type { AgentHostAccess } from '../../remote-hosts/fleet-types.ts';
import type { DeviceGrantRecord, PolicyStateSnapshot } from './policy.ts';
import type {
  CatalogLocationRow,
  CatalogOperation,
  CatalogProjectRow,
  CatalogSessionRow,
  CommandKind,
  CommandReceiptRecord,
  CommandReceiptStatus,
  InstanceRef,
  SourceMapRecord,
  VectorClock,
} from './types.ts';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS catalog_meta (
  space_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (space_id, key)
);

CREATE TABLE IF NOT EXISTS catalog_policy_grant (
  space_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  operations_json TEXT NOT NULL,
  project_ids_json TEXT,
  expires_at INTEGER,
  membership_epoch INTEGER NOT NULL,
  policy_revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, device_id)
);

CREATE TABLE IF NOT EXISTS catalog_revoked_device (
  space_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  revoked_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, device_id)
);

CREATE TABLE IF NOT EXISTS catalog_project (
  space_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  icon_ref TEXT,
  color TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (space_id, project_id)
);

CREATE TABLE IF NOT EXISTS catalog_location (
  space_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  gateway_id TEXT NOT NULL,
  runtime_id TEXT NOT NULL,
  source_device_name TEXT,
  workspace_ref TEXT NOT NULL,
  checkout_ref TEXT,
  label TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (space_id, location_id)
);
CREATE INDEX IF NOT EXISTS idx_catalog_location_project ON catalog_location(space_id, project_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_catalog_location_unique_instance_ws
  ON catalog_location(space_id, device_id, gateway_id, runtime_id, workspace_ref);

CREATE TABLE IF NOT EXISTS catalog_source_map (
  space_id TEXT NOT NULL,
  gateway_id TEXT NOT NULL,
  runtime_id TEXT NOT NULL,
  native_workspace_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  sid TEXT NOT NULL,
  local_directory TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, gateway_id, runtime_id, native_workspace_id, native_session_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_catalog_source_map_sid ON catalog_source_map(space_id, sid);

CREATE TABLE IF NOT EXISTS catalog_session_link (
  space_id TEXT NOT NULL,
  sid TEXT NOT NULL,
  project_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  parent_sid TEXT,
  fork_source_sid TEXT,
  title TEXT NOT NULL,
  source_device_name TEXT,
  writer_device_id TEXT NOT NULL,
  writer_gateway_id TEXT NOT NULL,
  writer_runtime_id TEXT NOT NULL,
  writer_epoch INTEGER NOT NULL DEFAULT 1,
  content_revision INTEGER NOT NULL DEFAULT 0,
  last_settled_turn TEXT,
  activity_updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER NOT NULL DEFAULT 0,
  partition_scope TEXT NOT NULL,
  replica_refs_json TEXT NOT NULL DEFAULT '[]',
  read_only INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER,
  PRIMARY KEY (space_id, sid)
);
CREATE INDEX IF NOT EXISTS idx_catalog_session_activity
  ON catalog_session_link(space_id, activity_updated_at DESC, sid DESC);
CREATE INDEX IF NOT EXISTS idx_catalog_session_parent ON catalog_session_link(space_id, parent_sid) WHERE parent_sid IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_catalog_session_project
  ON catalog_session_link(space_id, project_id, activity_updated_at DESC, sid DESC);

CREATE TABLE IF NOT EXISTS catalog_org_state (
  space_id TEXT NOT NULL,
  collection_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  field TEXT NOT NULL,
  value_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  op_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  conflict_versions_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (space_id, collection_id, resource_id, field)
);

CREATE TABLE IF NOT EXISTS catalog_partition (
  space_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  collection TEXT NOT NULL,
  partition_index INTEGER NOT NULL,
  key_count INTEGER NOT NULL DEFAULT 0,
  complete INTEGER NOT NULL DEFAULT 1,
  vector_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, scope)
);

CREATE TABLE IF NOT EXISTS catalog_command_receipt (
  space_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  target_device_id TEXT NOT NULL,
  target_gateway_id TEXT NOT NULL,
  target_runtime_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  native_input_id TEXT NOT NULL,
  writer_epoch INTEGER NOT NULL,
  kind TEXT NOT NULL,
  pending_id TEXT,
  status TEXT NOT NULL,
  result_json TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, scope_kind, resource_id, command_id)
);
CREATE INDEX IF NOT EXISTS idx_catalog_receipt_pending
  ON catalog_command_receipt(space_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_catalog_receipt_pending_winner
  ON catalog_command_receipt(space_id, resource_id, writer_epoch, pending_id)
  WHERE pending_id IS NOT NULL AND status IN ('accepted', 'completed');

CREATE TABLE IF NOT EXISTS catalog_handover (
  space_id TEXT NOT NULL,
  sid TEXT NOT NULL,
  writer_epoch INTEGER NOT NULL,
  state TEXT NOT NULL,
  handover_token TEXT,
  target_device_id TEXT,
  target_gateway_id TEXT,
  target_runtime_id TEXT,
  state_digest TEXT,
  worktree_ref TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, sid, writer_epoch)
);

CREATE TABLE IF NOT EXISTS catalog_session_replica (
  space_id TEXT NOT NULL,
  sid TEXT NOT NULL,
  writer_epoch INTEGER NOT NULL,
  covered_revision INTEGER NOT NULL,
  covered_through_turn TEXT,
  manifest_digest TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  chunks_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, sid)
);

CREATE TABLE IF NOT EXISTS catalog_body_page (
  space_id TEXT NOT NULL, sid TEXT NOT NULL, writer_epoch INTEGER NOT NULL,
  seal TEXT NOT NULL, before_key TEXT NOT NULL, next_key TEXT, missing_before TEXT,
  revision INTEGER NOT NULL, digest TEXT NOT NULL, messages TEXT NOT NULL, source_device TEXT NOT NULL,
  PRIMARY KEY (space_id, sid, writer_epoch, seal, before_key)
);
CREATE INDEX IF NOT EXISTS idx_catalog_body_cursor
  ON catalog_body_page(space_id, sid, writer_epoch, before_key, revision DESC);
CREATE TABLE IF NOT EXISTS catalog_body_link (
  space_id TEXT NOT NULL, sid TEXT NOT NULL, writer_epoch INTEGER NOT NULL,
  seal TEXT NOT NULL, cursor TEXT NOT NULL, base_seal TEXT NOT NULL,
  PRIMARY KEY (space_id, sid, writer_epoch, seal)
);
CREATE INDEX IF NOT EXISTS idx_catalog_body_link_cursor ON catalog_body_link(space_id,sid,writer_epoch,cursor);
CREATE TABLE IF NOT EXISTS catalog_body_source (
  space_id TEXT NOT NULL, sid TEXT NOT NULL, source_ref TEXT NOT NULL,
  PRIMARY KEY (space_id, sid, source_ref)
);
CREATE TABLE IF NOT EXISTS catalog_seal_state (
  space_id TEXT NOT NULL,
  sid TEXT NOT NULL,
  writer_epoch INTEGER NOT NULL,
  checked_revision INTEGER NOT NULL,
  checked_updated_at INTEGER NOT NULL,
  seal_dirty INTEGER NOT NULL DEFAULT 0,
  dirty_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (space_id, sid)
);
CREATE TRIGGER IF NOT EXISTS catalog_body_unlink AFTER DELETE ON catalog_body_page WHEN OLD.before_key=''
BEGIN
  DELETE FROM catalog_body_link WHERE space_id=OLD.space_id AND sid=OLD.sid AND writer_epoch=OLD.writer_epoch AND seal=OLD.seal;
END;

CREATE TABLE IF NOT EXISTS catalog_publish_state (
  space_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, kind, entity_id)
);
`;

export function stableId(prefix: string, parts: readonly string[]): string {
  const hash = crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
  return `${prefix}_${hash}`;
}

export function makeSessionAnchor(activityUpdatedAt: number, sid: string): string {
  return Buffer.from(JSON.stringify({ a: activityUpdatedAt, s: sid }), 'utf8').toString('base64url');
}

export function parseSessionAnchor(anchor: string): { readonly activityUpdatedAt: number; readonly sid: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(anchor, 'base64url').toString('utf8')) as { a?: unknown; s?: unknown };
    if (typeof parsed.a === 'number' && Number.isFinite(parsed.a) && typeof parsed.s === 'string' && parsed.s) {
      return { activityUpdatedAt: parsed.a, sid: parsed.s };
    }
    return null;
  } catch {
    return null;
  }
}

export function makeProjectAnchor(updatedAt: number, projectId: string): string {
  return Buffer.from(JSON.stringify({ u: updatedAt, p: projectId }), 'utf8').toString('base64url');
}

export function parseProjectAnchor(anchor: string): { readonly updatedAt: number; readonly projectId: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(anchor, 'base64url').toString('utf8')) as { u?: unknown; p?: unknown };
    if (typeof parsed.u === 'number' && Number.isFinite(parsed.u) && typeof parsed.p === 'string' && parsed.p) {
      return { updatedAt: parsed.u, projectId: parsed.p };
    }
    return null;
  } catch {
    return null;
  }
}

export interface CatalogStoreOptions {
  readonly db: SqliteDb;
  readonly spaceId: string;
  readonly partitionCapacity: number;
  readonly now: () => number;
  readonly resolveDeviceName?: (deviceId: string, instanceId?: string) => string | undefined;
}

export function createCatalogStore(options: CatalogStoreOptions) {
  const { db, spaceId, partitionCapacity, now } = options;
  db.exec(SCHEMA_SQL);

  const getMeta = (key: string): string | undefined => {
    const row = db
      .prepare('SELECT value FROM catalog_meta WHERE space_id = ? AND key = ?')
      .get<{ value: string }>(spaceId, key);
    return row?.value;
  };

  const setMeta = (key: string, value: string): void => {
    db.prepare(
      `INSERT INTO catalog_meta(space_id, key, value) VALUES (?, ?, ?)
       ON CONFLICT(space_id, key) DO UPDATE SET value = excluded.value`,
    ).run(spaceId, key, value);
  };

  const getNumberMeta = (key: string, fallback: number): number => {
    const raw = getMeta(key);
    const num = raw !== undefined ? Number(raw) : Number.NaN;
    return Number.isFinite(num) ? num : fallback;
  };

  const bumpCatalogRevision = (): number => {
    const next = getNumberMeta('catalog_revision', 0) + 1;
    setMeta('catalog_revision', String(next));
    return next;
  };

  const getCatalogRevision = (): number => getNumberMeta('catalog_revision', 0);

  // ---- Policy persistence ----

  const getPolicyState = (): PolicyStateSnapshot => {
    const membershipEpoch = getNumberMeta('membership_epoch', 1);
    const policyRevision = getNumberMeta('policy_revision', 1);
    const fleetAccessOverride = getMeta('fleet_access_override') as AgentHostAccess | undefined;
    const revokedRows = db
      .prepare('SELECT device_id FROM catalog_revoked_device WHERE space_id = ?')
      .all<{ device_id: string }>(spaceId);
    const grantRows = db
      .prepare('SELECT * FROM catalog_policy_grant WHERE space_id = ?')
      .all<{
        device_id: string;
        operations_json: string;
        project_ids_json: string | null;
        expires_at: number | null;
        membership_epoch: number;
        policy_revision: number;
      }>(spaceId);

    const grants = new Map<string, DeviceGrantRecord>();
    for (const row of grantRows) {
      grants.set(row.device_id, {
        deviceId: row.device_id,
        operations: JSON.parse(row.operations_json) as CatalogOperation[],
        ...(row.project_ids_json ? { projectIds: JSON.parse(row.project_ids_json) as string[] } : {}),
        ...(typeof row.expires_at === 'number' ? { expiresAt: row.expires_at } : {}),
        membershipEpoch: row.membership_epoch,
        policyRevision: row.policy_revision,
      });
    }
    return {
      membershipEpoch,
      policyRevision,
      revokedDevices: new Set(revokedRows.map((r) => r.device_id)),
      grants,
      fleetAccessOverride,
    };
  };

  const setDeviceGrant = (input: {
    readonly deviceId: string;
    readonly operations: readonly CatalogOperation[];
    readonly projectIds?: readonly string[];
    readonly expiresAt?: number;
  }) => {
    return db.transaction(() => {
      const membershipEpoch = getNumberMeta('membership_epoch', 1);
      const policyRevision = getNumberMeta('policy_revision', 1) + 1;
      setMeta('policy_revision', String(policyRevision));
      db.prepare('DELETE FROM catalog_revoked_device WHERE space_id = ? AND device_id = ?').run(spaceId, input.deviceId);
      db.prepare(
        `INSERT INTO catalog_policy_grant(
           space_id, device_id, operations_json, project_ids_json, expires_at, membership_epoch, policy_revision, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(space_id, device_id) DO UPDATE SET
           operations_json = excluded.operations_json,
           project_ids_json = excluded.project_ids_json,
           expires_at = excluded.expires_at,
           membership_epoch = excluded.membership_epoch,
           policy_revision = excluded.policy_revision,
           updated_at = excluded.updated_at`,
      ).run(
        spaceId,
        input.deviceId,
        JSON.stringify([...new Set(input.operations)]),
        input.projectIds ? JSON.stringify([...new Set(input.projectIds)]) : null,
        input.expiresAt ?? null,
        membershipEpoch,
        policyRevision,
        now(),
      );
      return { membershipEpoch, policyRevision };
    });
  };

  const revokeDevice = (deviceId: string) => {
    return db.transaction(() => {
      const membershipEpoch = getNumberMeta('membership_epoch', 1) + 1;
      const policyRevision = getNumberMeta('policy_revision', 1) + 1;
      setMeta('membership_epoch', String(membershipEpoch));
      setMeta('policy_revision', String(policyRevision));
      db.prepare(
        `INSERT INTO catalog_revoked_device(space_id, device_id, revoked_at) VALUES (?, ?, ?)
         ON CONFLICT(space_id, device_id) DO UPDATE SET revoked_at = excluded.revoked_at`,
      ).run(spaceId, deviceId, now());
      db.prepare('DELETE FROM catalog_policy_grant WHERE space_id = ? AND device_id = ?').run(spaceId, deviceId);
      db.prepare(`DELETE FROM catalog_session_replica WHERE space_id = ? AND sid IN
        (SELECT sid FROM catalog_session_link WHERE space_id = ? AND writer_device_id = ?)`)
        .run(spaceId, spaceId, deviceId);
      db.prepare(`DELETE FROM catalog_body_page WHERE space_id = ? AND sid IN
        (SELECT sid FROM catalog_session_link WHERE space_id = ? AND writer_device_id = ?
         UNION SELECT sid FROM catalog_body_page WHERE space_id = ? AND source_device = ?)`)
        .run(spaceId, spaceId, deviceId, spaceId, deviceId);
      return { membershipEpoch, policyRevision };
    });
  };

  const setFleetAccessOverride = (access: AgentHostAccess | null) => {
    return db.transaction(() => {
      const policyRevision = getNumberMeta('policy_revision', 1) + 1;
      setMeta('policy_revision', String(policyRevision));
      if (access === null) {
        db.prepare("DELETE FROM catalog_meta WHERE space_id = ? AND key = 'fleet_access_override'").run(spaceId);
      } else {
        setMeta('fleet_access_override', access);
      }
      return { membershipEpoch: getNumberMeta('membership_epoch', 1), policyRevision };
    });
  };

  const bumpPolicyRevision = () => {
    return db.transaction(() => {
      const policyRevision = getNumberMeta('policy_revision', 1) + 1;
      setMeta('policy_revision', String(policyRevision));
      return { membershipEpoch: getNumberMeta('membership_epoch', 1), policyRevision };
    });
  };

  // ---- Partitions ----

  const ensurePartition = (scope: string, collection: string, partitionIndex: number): void => {
    db.prepare(
      `INSERT OR IGNORE INTO catalog_partition(space_id, scope, collection, partition_index, key_count, complete, vector_json, updated_at)
       VALUES (?, ?, ?, ?, 0, 1, '{}', ?)`,
    ).run(spaceId, scope, collection, partitionIndex, now());
  };

  const allocateSessionPartition = (): string => {
    const rows = db
      .prepare(
        `SELECT scope, partition_index, key_count FROM catalog_partition
         WHERE space_id = ? AND collection = 'sessions'
         ORDER BY partition_index DESC LIMIT 1`,
      )
      .all<{ scope: string; partition_index: number; key_count: number }>(spaceId);
    const latest = rows[0];
    if (latest && latest.key_count < partitionCapacity) {
      return latest.scope;
    }
    const nextIndex = latest ? latest.partition_index + 1 : 0;
    const scope = `catalog:${spaceId}:sessions:${nextIndex}`;
    ensurePartition(scope, 'sessions', nextIndex);
    return scope;
  };

  const incrementPartitionKeyCount = (scope: string): void => {
    db.prepare(
      `UPDATE catalog_partition SET key_count = key_count + 1, updated_at = ?
       WHERE space_id = ? AND scope = ?`,
    ).run(now(), spaceId, scope);
  };

  const normalizeVectorClock = (vector: VectorClock): VectorClock => {
    const out: Record<string, number> = {};
    for (const key of Object.keys(vector).sort()) {
      const seq = vector[key];
      if (typeof seq === 'number' && Number.isFinite(seq) && seq > 0) {
        out[key] = seq;
      }
    }
    return out;
  };

  const updatePartitionVector = (scope: string, vector: VectorClock, complete?: boolean): boolean => {
    const normalizedJson = JSON.stringify(normalizeVectorClock(vector));
    const existing = db
      .prepare('SELECT scope, complete, vector_json FROM catalog_partition WHERE space_id = ? AND scope = ?')
      .get<{ scope: string; complete: number; vector_json: string }>(spaceId, scope);
    if (!existing) {
      const collection = scope.includes(':sessions:') ? 'sessions' : scope.endsWith(':org') ? 'org' : 'projects';
      const idxMatch = /:(\d+)$/.exec(scope);
      ensurePartition(scope, collection, idxMatch ? Number(idxMatch[1]) : 0);
    }
    const nextComplete = complete === undefined ? (existing?.complete ?? 1) : complete ? 1 : 0;
    const changed = !existing || existing.vector_json !== normalizedJson || existing.complete !== nextComplete;
    if (changed) {
      db.prepare(
        `UPDATE catalog_partition SET vector_json = ?, complete = COALESCE(?, complete), updated_at = ?
         WHERE space_id = ? AND scope = ?`,
      ).run(normalizedJson, complete === undefined ? null : complete ? 1 : 0, now(), spaceId, scope);
    }
    return changed;
  };

  const getPartitionCoverage = (): {
    readonly coverage: Record<string, VectorClock>;
    readonly scopes: readonly string[];
    readonly incompleteScopes: readonly string[];
  } => {
    const rows = db
      .prepare('SELECT scope, complete, vector_json FROM catalog_partition WHERE space_id = ? ORDER BY scope ASC')
      .all<{ scope: string; complete: number; vector_json: string }>(spaceId);
    const coverage: Record<string, VectorClock> = {};
    const scopes: string[] = [];
    const incompleteScopes: string[] = [];
    for (const row of rows) {
      scopes.push(row.scope);
      coverage[row.scope] = JSON.parse(row.vector_json) as VectorClock;
      if (!row.complete) incompleteScopes.push(row.scope);
    }
    return { coverage, scopes, incompleteScopes };
  };

  const setDirectoryPartial = (directory: string, partial: boolean): void => {
    const key = `partial_dir:${directory}`;
    if (partial) {
      setMeta(key, String(now()));
    } else {
      db.prepare('DELETE FROM catalog_meta WHERE space_id = ? AND key = ?').run(spaceId, key);
    }
  };

  const listPartialDirectories = (): string[] => {
    const rows = db
      .prepare("SELECT key FROM catalog_meta WHERE space_id = ? AND key LIKE 'partial_dir:%' ORDER BY key ASC")
      .all<{ key: string }>(spaceId);
    return rows.map((r) => r.key.slice('partial_dir:'.length));
  };

  const getPublishedFingerprint = (kind: 'project' | 'session', entityId: string): string | null => {
    const row = db
      .prepare('SELECT fingerprint FROM catalog_publish_state WHERE space_id = ? AND kind = ? AND entity_id = ?')
      .get<{ fingerprint: string }>(spaceId, kind, entityId);
    return row?.fingerprint ?? null;
  };

  const markPublished = (kind: 'project' | 'session', entityId: string, fingerprint: string): void => {
    db.prepare(
      `INSERT INTO catalog_publish_state(space_id, kind, entity_id, fingerprint, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(space_id, kind, entity_id) DO UPDATE SET
         fingerprint = excluded.fingerprint,
         updated_at = excluded.updated_at`,
    ).run(spaceId, kind, entityId, fingerprint, now());
  };

  const clearPublished = (kind: 'project' | 'session', entityId: string): void => {
    db.prepare('DELETE FROM catalog_publish_state WHERE space_id = ? AND kind = ? AND entity_id = ?').run(
      spaceId,
      kind,
      entityId,
    );
  };

  const listPublishedEntities = (): Array<{
    readonly kind: 'project' | 'session';
    readonly entityId: string;
    readonly fingerprint: string;
  }> => {
    const rows = db
      .prepare('SELECT kind, entity_id, fingerprint FROM catalog_publish_state WHERE space_id = ?')
      .all<{ kind: 'project' | 'session'; entity_id: string; fingerprint: string }>(spaceId);
    return rows.map((r) => ({ kind: r.kind, entityId: r.entity_id, fingerprint: r.fingerprint }));
  };

  const renameProject = (projectId: string, name: string): CatalogProjectRow | null => {
    return db.transaction(() => {
      const existing = db
        .prepare('SELECT project_id FROM catalog_project WHERE space_id = ? AND project_id = ? AND deleted_at IS NULL')
        .get<{ project_id: string }>(spaceId, projectId);
      if (!existing) return null;
      db.prepare(
        `UPDATE catalog_project SET name = ?, updated_at = ?, revision = revision + 1
         WHERE space_id = ? AND project_id = ?`,
      ).run(name, now(), spaceId, projectId);
      bumpCatalogRevision();
      return getProject(projectId);
    });
  };

  const inspectSessionForRename = (
    sid: string,
  ):
    | { readonly status: 'not_found' }
    | { readonly status: 'deleted' }
    | { readonly status: 'read_only'; readonly session: CatalogSessionRow }
    | { readonly status: 'ok'; readonly session: CatalogSessionRow } => {
    const row = db
      .prepare('SELECT * FROM catalog_session_link WHERE space_id = ? AND sid = ?')
      .get<Parameters<typeof projectSessionRow>[0] & { deleted_at: number | null; read_only: number }>(spaceId, sid);
    if (!row) return { status: 'not_found' };
    if (row.deleted_at !== null) return { status: 'deleted' };
    const session = projectSessionRow(row);
    if (row.read_only) return { status: 'read_only', session };
    return { status: 'ok', session };
  };

  const renameSession = (
    sid: string,
    title: string,
  ): { readonly ok: boolean; readonly code?: string; readonly session?: CatalogSessionRow; readonly changed?: boolean } => {
    return db.transaction(() => {
      const row = db
        .prepare('SELECT title, deleted_at, read_only, content_revision FROM catalog_session_link WHERE space_id = ? AND sid = ?')
        .get<{ title: string; deleted_at: number | null; read_only: number; content_revision: number }>(spaceId, sid);
      if (!row) return { ok: false, code: 'not_found' };
      if (row.deleted_at !== null) return { ok: false, code: 'session_deleted' };
      if (row.read_only) return { ok: false, code: 'read_only_session' };
      if (row.title === title) {
        return { ok: true, session: getSession(sid, true)!, changed: false };
      }
      db.prepare(
        `UPDATE catalog_session_link
         SET title = ?, updated_at = ?, content_revision = content_revision + 1
         WHERE space_id = ? AND sid = ?`,
      ).run(title, now(), spaceId, sid);
      bumpCatalogRevision();
      return { ok: true, session: getSession(sid, true)!, changed: true };
    });
  };

  const hideSession = (sid: string): boolean => {
    return db.transaction(() => {
      const res = db
        .prepare('UPDATE catalog_session_link SET hidden = 1, updated_at = ? WHERE space_id = ? AND sid = ? AND deleted_at IS NULL')
        .run(now(), spaceId, sid);
      if (res.changes > 0) bumpCatalogRevision();
      return res.changes > 0;
    });
  };

  const deleteSession = (sid: string): { readonly deleted: boolean; readonly partitionScope?: string; readonly changed: boolean } => {
    return db.transaction(() => {
      const row = db
        .prepare('SELECT partition_scope, deleted_at FROM catalog_session_link WHERE space_id = ? AND sid = ?')
        .get<{ partition_scope: string; deleted_at: number | null }>(spaceId, sid);
      if (!row) return { deleted: false, changed: false };
      let changed = false;
      if (row.deleted_at === null) {
        db.prepare('DELETE FROM catalog_session_replica WHERE space_id = ? AND sid = ?').run(spaceId, sid);
        db.prepare('DELETE FROM catalog_body_page WHERE space_id = ? AND sid = ?').run(spaceId, sid);
        db.prepare('DELETE FROM catalog_body_source WHERE space_id = ? AND sid = ?').run(spaceId, sid);
        db.prepare('DELETE FROM catalog_seal_state WHERE space_id = ? AND sid = ?').run(spaceId, sid);
        db.prepare('UPDATE catalog_session_link SET deleted_at = ?, hidden = 1, updated_at = ? WHERE space_id = ? AND sid = ?')
          .run(now(), now(), spaceId, sid);
        bumpCatalogRevision();
        changed = true;
      }
      return { deleted: true, partitionScope: row.partition_scope, changed };
    });
  };

  // ---- Projects & Locations ----

  const readLocationsForProject = (projectId: string): CatalogLocationRow[] => {
    const rows = db
      .prepare(
        `SELECT * FROM catalog_location
         WHERE space_id = ? AND project_id = ? AND deleted_at IS NULL
         ORDER BY created_at ASC, location_id ASC`,
      )
      .all<{
        location_id: string;
        project_id: string;
        device_id: string;
        gateway_id: string;
        runtime_id: string;
        source_device_name: string | null;
        workspace_ref: string;
        checkout_ref: string | null;
        label: string | null;
        created_at: number;
        updated_at: number;
      }>(spaceId, projectId);
    return rows.map((row) => {
      const resolvedName =
        row.source_device_name ?? options.resolveDeviceName?.(row.device_id, row.gateway_id) ?? undefined;
      return {
        locationId: row.location_id,
        spaceId,
        projectId: row.project_id,
        instance: {
          deviceId: row.device_id,
          gatewayId: row.gateway_id,
          runtimeId: row.runtime_id,
        },
        ...(resolvedName ? { sourceDeviceName: resolvedName } : {}),
        workspaceRef: row.workspace_ref,
        ...(row.checkout_ref ? { checkoutRef: row.checkout_ref } : {}),
        ...(row.label ? { label: row.label } : {}),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  };

  const getProject = (projectId: string): CatalogProjectRow | null => {
    const row = db
      .prepare('SELECT * FROM catalog_project WHERE space_id = ? AND project_id = ? AND deleted_at IS NULL')
      .get<{
        project_id: string;
        name: string;
        icon_ref: string | null;
        color: string | null;
        created_at: number;
        updated_at: number;
        archived_at: number;
        revision: number;
      }>(spaceId, projectId);
    if (!row) return null;
    const locations = readLocationsForProject(row.project_id);
    return {
      projectId: row.project_id,
      spaceId,
      name: row.name,
      ...(row.icon_ref ? { iconRef: row.icon_ref } : {}),
      ...(row.color ? { color: row.color } : {}),
      locationIds: locations.map((l) => l.locationId),
      locations,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archivedAt: row.archived_at,
      revision: row.revision,
      anchor: makeProjectAnchor(row.updated_at, row.project_id),
    };
  };

  const registerProjectAndLocation = (input: {
    readonly projectId?: string;
    readonly locationId?: string;
    readonly name: string;
    readonly iconRef?: string;
    readonly color?: string;
    readonly instance: InstanceRef;
    readonly sourceDeviceName?: string;
    readonly workspaceRef: string;
    readonly checkoutRef?: string;
    readonly label?: string;
    readonly preserveExistingName?: boolean;
    readonly createdAt?: number;
    readonly updatedAt?: number;
    readonly archivedAt?: number;
    readonly revision?: number;
    readonly fromReplica?: boolean;
  }): {
    readonly project: CatalogProjectRow;
    readonly location: CatalogLocationRow;
    readonly created: boolean;
    readonly changed: boolean;
  } => {
    return db.transaction(() => {
      const ts = now();
      type LocRow = {
        location_id: string;
        project_id: string;
        workspace_ref: string;
        source_device_name: string | null;
        checkout_ref: string | null;
        label: string | null;
        deleted_at: number | null;
      };
      const selectLocById = (locId: string): LocRow | undefined =>
        db
          .prepare(
            `SELECT location_id, project_id, workspace_ref, source_device_name, checkout_ref, label, deleted_at
             FROM catalog_location
             WHERE space_id = ? AND location_id = ?`,
          )
          .get<LocRow>(spaceId, locId);
      const existingLocById = input.locationId ? selectLocById(input.locationId) : undefined;
      let existingLoc =
        existingLocById ??
        db
          .prepare(
            `SELECT location_id, project_id, workspace_ref, source_device_name, checkout_ref, label, deleted_at
             FROM catalog_location
             WHERE space_id = ? AND device_id = ? AND gateway_id = ? AND runtime_id = ? AND workspace_ref = ?`,
          )
          .get<LocRow>(
            spaceId,
            input.instance.deviceId,
            input.instance.gatewayId,
            input.instance.runtimeId,
            input.workspaceRef,
          );

      // Never auto-merge same workspaceRef across different devices/instances!
      const projectId =
        input.projectId ??
        existingLoc?.project_id ??
        stableId('proj', [
          spaceId,
          input.instance.deviceId,
          input.instance.gatewayId,
          input.instance.runtimeId,
          input.workspaceRef,
        ]);

      const locationId =
        existingLoc?.location_id ??
        input.locationId ??
        stableId('loc', [
          spaceId,
          projectId,
          input.instance.deviceId,
          input.instance.gatewayId,
          input.instance.runtimeId,
          input.workspaceRef,
        ]);

      // Match hydrated sanitized location rows by deterministic locationId to prevent PRIMARY KEY collisions on local sync
      if (!existingLoc) {
        existingLoc = selectLocById(locationId);
      }

      const existingProj = db
        .prepare(
          'SELECT project_id, name, icon_ref, color, created_at, updated_at, archived_at, deleted_at, revision FROM catalog_project WHERE space_id = ? AND project_id = ?',
        )
        .get<{
          project_id: string;
          name: string;
          icon_ref: string | null;
          color: string | null;
          created_at: number;
          updated_at: number;
          archived_at: number;
          deleted_at: number | null;
          revision: number;
        }>(spaceId, projectId);

      let changed = false;
      if (!existingProj) {
        const createdAt = typeof input.createdAt === 'number' && input.createdAt > 0 ? input.createdAt : ts;
        const updatedAt = typeof input.updatedAt === 'number' && input.updatedAt > 0 ? Math.max(input.updatedAt, createdAt) : ts;
        const archivedAt = typeof input.archivedAt === 'number' && input.archivedAt >= 0 ? input.archivedAt : 0;
        const revision = typeof input.revision === 'number' && input.revision >= 1 ? input.revision : 1;
        db.prepare(
          `INSERT INTO catalog_project(space_id, project_id, name, icon_ref, color, created_at, updated_at, archived_at, revision)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(spaceId, projectId, input.name, input.iconRef ?? null, input.color ?? null, createdAt, updatedAt, archivedAt, revision);
        changed = true;
      } else if (input.fromReplica) {
        const incomingRev = typeof input.revision === 'number' && input.revision >= 1 ? input.revision : existingProj.revision;
        const incomingCreatedAt =
          typeof input.createdAt === 'number' && input.createdAt > 0
            ? Math.min(existingProj.created_at, input.createdAt)
            : existingProj.created_at;
        const incomingUpdatedAt =
          typeof input.updatedAt === 'number' && input.updatedAt > 0
            ? Math.max(existingProj.updated_at, input.updatedAt)
            : existingProj.updated_at;
        const incomingWins =
          existingProj.deleted_at !== null ||
          incomingRev > existingProj.revision ||
          (incomingRev === existingProj.revision && incomingUpdatedAt > existingProj.updated_at) ||
          (incomingRev === existingProj.revision &&
            incomingUpdatedAt === existingProj.updated_at &&
            Boolean(input.name) &&
            input.name > existingProj.name);
        const nextName = incomingWins ? (input.name || existingProj.name) : existingProj.name;
        const nextIcon = incomingWins
          ? (input.iconRef !== undefined ? input.iconRef : existingProj.icon_ref)
          : (existingProj.icon_ref ?? input.iconRef ?? null);
        const nextColor = incomingWins
          ? (input.color !== undefined ? input.color : existingProj.color)
          : (existingProj.color ?? input.color ?? null);
        const nextArchived = incomingWins
          ? (typeof input.archivedAt === 'number' && input.archivedAt >= 0 ? input.archivedAt : existingProj.archived_at)
          : existingProj.archived_at;
        const nextRevision = Math.max(existingProj.revision, incomingRev);
        if (
          existingProj.deleted_at !== null ||
          nextName !== existingProj.name ||
          nextIcon !== existingProj.icon_ref ||
          nextColor !== existingProj.color ||
          incomingCreatedAt !== existingProj.created_at ||
          incomingUpdatedAt !== existingProj.updated_at ||
          nextArchived !== existingProj.archived_at ||
          nextRevision !== existingProj.revision
        ) {
          db.prepare(
            `UPDATE catalog_project
             SET name = ?,
                 icon_ref = ?,
                 color = ?,
                 created_at = ?,
                 updated_at = ?,
                 archived_at = ?,
                 deleted_at = NULL,
                 revision = ?
             WHERE space_id = ? AND project_id = ?`,
          ).run(
            nextName,
            nextIcon ?? null,
            nextColor ?? null,
            incomingCreatedAt,
            incomingUpdatedAt,
            nextArchived,
            nextRevision,
            spaceId,
            projectId,
          );
          changed = true;
        }
      } else {
        const nextName = input.preserveExistingName && existingProj.name ? existingProj.name : (input.name || existingProj.name);
        const nextIcon = input.iconRef !== undefined ? input.iconRef : existingProj.icon_ref;
        const nextColor = input.color !== undefined ? input.color : existingProj.color;
        if (
          existingProj.deleted_at !== null ||
          nextName !== existingProj.name ||
          nextIcon !== existingProj.icon_ref ||
          nextColor !== existingProj.color
        ) {
          db.prepare(
            `UPDATE catalog_project
             SET name = ?,
                 icon_ref = ?,
                 color = ?,
                 deleted_at = NULL,
                 updated_at = ?,
                 revision = revision + 1
             WHERE space_id = ? AND project_id = ?`,
          ).run(nextName, nextIcon ?? null, nextColor ?? null, ts, spaceId, projectId);
          changed = true;
        }
      }

      if (!existingLoc) {
        db.prepare(
          `INSERT INTO catalog_location(
             space_id, location_id, project_id, device_id, gateway_id, runtime_id,
             source_device_name, workspace_ref, checkout_ref, label, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          spaceId,
          locationId,
          projectId,
          input.instance.deviceId,
          input.instance.gatewayId,
          input.instance.runtimeId,
          input.sourceDeviceName ?? null,
          input.workspaceRef,
          input.checkoutRef ?? null,
          input.label ?? null,
          ts,
          ts,
        );
        changed = true;
      } else {
        const incomingIsSanitized = input.workspaceRef.startsWith('wsref_');
        const existingIsSanitized = existingLoc.workspace_ref.startsWith('wsref_');
        // Real local path upgrades sanitized wsref_*; sanitized remote replay never overwrites a real local path
        const nextWorkspaceRef = !incomingIsSanitized
          ? input.workspaceRef
          : existingIsSanitized
            ? input.workspaceRef
            : existingLoc.workspace_ref;
        const nextDevName = input.sourceDeviceName !== undefined ? input.sourceDeviceName : existingLoc.source_device_name;
        const nextCheckout = input.checkoutRef !== undefined ? input.checkoutRef : existingLoc.checkout_ref;
        const nextLabel = input.label !== undefined ? input.label : existingLoc.label;
        if (
          existingLoc.deleted_at !== null ||
          nextWorkspaceRef !== existingLoc.workspace_ref ||
          nextDevName !== existingLoc.source_device_name ||
          nextCheckout !== existingLoc.checkout_ref ||
          nextLabel !== existingLoc.label
        ) {
          db.prepare(
            `UPDATE catalog_location
             SET workspace_ref = ?,
                 source_device_name = ?,
                 checkout_ref = ?,
                 label = ?,
                 deleted_at = NULL,
                 updated_at = ?
             WHERE space_id = ? AND location_id = ?`,
          ).run(nextWorkspaceRef, nextDevName ?? null, nextCheckout ?? null, nextLabel ?? null, ts, spaceId, locationId);
          changed = true;
        }
      }

      if (changed) {
        ensurePartition(`catalog:${spaceId}:projects`, 'projects', 0);
        bumpCatalogRevision();
      }
      const project = getProject(projectId)!;
      const location = project.locations.find((l) => l.locationId === locationId)!;
      return { project, location, created: !existingLoc || existingLoc.deleted_at !== null, changed };
    });
  };

  // ---- Source Map & Session Link ----

  const resolveOrCreateSourceMap = (input: {
    readonly gatewayId: string;
    readonly runtimeId: string;
    readonly nativeWorkspaceId: string;
    readonly nativeSessionId: string;
    readonly localDirectory?: string;
    readonly preferredSid?: string;
  }): { readonly map: SourceMapRecord; readonly created: boolean } => {
    const existing = db
      .prepare(
        `SELECT * FROM catalog_source_map
         WHERE space_id = ? AND gateway_id = ? AND runtime_id = ? AND native_workspace_id = ? AND native_session_id = ?`,
      )
      .get<{
        sid: string;
        gateway_id: string;
        runtime_id: string;
        native_workspace_id: string;
        native_session_id: string;
        local_directory: string;
        created_at: number;
        updated_at: number;
      }>(spaceId, input.gatewayId, input.runtimeId, input.nativeWorkspaceId, input.nativeSessionId);

    const ts = now();
    if (existing) {
      if (input.localDirectory && input.localDirectory !== existing.local_directory) {
        db.prepare(
          `UPDATE catalog_source_map SET local_directory = ?, updated_at = ?
           WHERE space_id = ? AND sid = ?`,
        ).run(input.localDirectory, ts, spaceId, existing.sid);
      }
      return {
        created: false,
        map: {
          spaceId,
          sid: existing.sid,
          gatewayId: existing.gateway_id,
          runtimeId: existing.runtime_id,
          nativeWorkspaceId: existing.native_workspace_id,
          nativeSessionId: existing.native_session_id,
          localDirectory: input.localDirectory || existing.local_directory,
          createdAt: existing.created_at,
          updatedAt: ts,
        },
      };
    }

    const sid =
      input.preferredSid ??
      stableId('sid', [
        spaceId,
        input.gatewayId,
        input.runtimeId,
        input.nativeWorkspaceId,
        input.nativeSessionId,
      ]);

    db.prepare(
      `INSERT INTO catalog_source_map(
         space_id, gateway_id, runtime_id, native_workspace_id, native_session_id, sid, local_directory, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      spaceId,
      input.gatewayId,
      input.runtimeId,
      input.nativeWorkspaceId,
      input.nativeSessionId,
      sid,
      input.localDirectory ?? '',
      ts,
      ts,
    );
    return {
      created: true,
      map: {
        spaceId,
        sid,
        gatewayId: input.gatewayId,
        runtimeId: input.runtimeId,
        nativeWorkspaceId: input.nativeWorkspaceId,
        nativeSessionId: input.nativeSessionId,
        localDirectory: input.localDirectory ?? '',
        createdAt: ts,
        updatedAt: ts,
      },
    };
  };

  const getSourceMapBySid = (sid: string): SourceMapRecord | null => {
    const row = db
      .prepare('SELECT * FROM catalog_source_map WHERE space_id = ? AND sid = ?')
      .get<{
        sid: string;
        gateway_id: string;
        runtime_id: string;
        native_workspace_id: string;
        native_session_id: string;
        local_directory: string;
        created_at: number;
        updated_at: number;
      }>(spaceId, sid);
    if (!row) return null;
    return {
      spaceId,
      sid: row.sid,
      gatewayId: row.gateway_id,
      runtimeId: row.runtime_id,
      nativeWorkspaceId: row.native_workspace_id,
      nativeSessionId: row.native_session_id,
      localDirectory: row.local_directory,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  };

  const readOrgFieldsForResource = (collectionId: string, resourceId: string): Map<string, unknown> => {
    const rows = db
      .prepare('SELECT field, value_json FROM catalog_org_state WHERE space_id = ? AND collection_id = ? AND resource_id = ?')
      .all<{ field: string; value_json: string }>(spaceId, collectionId, resourceId);
    const map = new Map<string, unknown>();
    for (const row of rows) {
      map.set(row.field, JSON.parse(row.value_json));
    }
    return map;
  };

  const mergeOrgField = (input: {
    readonly collectionId: string;
    readonly resourceId: string;
    readonly field: string;
    readonly value: unknown;
    readonly revision?: number;
    readonly opId?: string;
    readonly updatedAt?: number;
  }): {
    readonly collectionId: string;
    readonly resourceId: string;
    readonly field: string;
    readonly value: unknown;
    readonly revision: number;
    readonly opId: string;
    readonly updatedAt: number;
    readonly conflictVersions: readonly unknown[];
    readonly changed: boolean;
  } => {
    return db.transaction(() => {
      const ts = input.updatedAt ?? now();
      const opId = input.opId ?? `${ts}:${crypto.randomUUID()}`;
      const existing = db
        .prepare(
          `SELECT value_json, revision, op_id, updated_at, conflict_versions_json
           FROM catalog_org_state
           WHERE space_id = ? AND collection_id = ? AND resource_id = ? AND field = ?`,
        )
        .get<{
          value_json: string;
          revision: number;
          op_id: string;
          updated_at: number;
          conflict_versions_json: string;
        }>(spaceId, input.collectionId, input.resourceId, input.field);

      const conflicts: unknown[] = existing ? (JSON.parse(existing.conflict_versions_json) as unknown[]) : [];
      const existingVal = existing ? (JSON.parse(existing.value_json) as unknown) : undefined;

      // Monotonic max for read_watermark on the same content history
      if (input.field === 'read_watermark') {
        const nextNum = typeof input.value === 'number' && Number.isFinite(input.value) ? input.value : 0;
        const prevNum = typeof existingVal === 'number' && Number.isFinite(existingVal) ? existingVal : 0;
        if (existing && nextNum <= prevNum) {
          return {
            collectionId: input.collectionId,
            resourceId: input.resourceId,
            field: input.field,
            value: prevNum,
            revision: existing.revision,
            opId: existing.op_id,
            updatedAt: existing.updated_at,
            conflictVersions: conflicts,
            changed: false,
          };
        }
        const nextRev = Math.max(input.revision ?? (existing ? existing.revision + 1 : 1), existing ? existing.revision + 1 : 1);
        db.prepare(
          `INSERT INTO catalog_org_state(space_id, collection_id, resource_id, field, value_json, revision, op_id, updated_at, conflict_versions_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]')
           ON CONFLICT(space_id, collection_id, resource_id, field) DO UPDATE SET
             value_json = excluded.value_json,
             revision = excluded.revision,
             op_id = excluded.op_id,
             updated_at = excluded.updated_at`,
        ).run(spaceId, input.collectionId, input.resourceId, input.field, JSON.stringify(nextNum), nextRev, opId, ts);
        ensurePartition(`catalog:${spaceId}:org`, 'org', 0);
        bumpCatalogRevision();
        return {
          collectionId: input.collectionId,
          resourceId: input.resourceId,
          field: input.field,
          value: nextNum,
          revision: nextRev,
          opId,
          updatedAt: ts,
          conflictVersions: [],
          changed: true,
        };
      }

      const incomingRev = input.revision ?? (existing ? existing.revision + 1 : 1);
      if (existing) {
        if (incomingRev < existing.revision) {
          return {
            collectionId: input.collectionId,
            resourceId: input.resourceId,
            field: input.field,
            value: existingVal,
            revision: existing.revision,
            opId: existing.op_id,
            updatedAt: existing.updated_at,
            conflictVersions: conflicts,
            changed: false,
          };
        }
        if (incomingRev === existing.revision && existing.op_id !== opId) {
          // Concurrent same-revision edit: deterministic opId tie-breaker, retain losing version for recovery
          if (opId < existing.op_id) {
            conflicts.push({ value: input.value, opId, updatedAt: ts });
            db.prepare(
              `UPDATE catalog_org_state SET conflict_versions_json = ?
               WHERE space_id = ? AND collection_id = ? AND resource_id = ? AND field = ?`,
            ).run(JSON.stringify(conflicts.slice(-16)), spaceId, input.collectionId, input.resourceId, input.field);
            return {
              collectionId: input.collectionId,
              resourceId: input.resourceId,
              field: input.field,
              value: existingVal,
              revision: existing.revision,
              opId: existing.op_id,
              updatedAt: existing.updated_at,
              conflictVersions: conflicts,
              changed: false,
            };
          }
          conflicts.push({ value: existingVal, opId: existing.op_id, updatedAt: existing.updated_at });
        }
      }

      const trimmedConflicts = conflicts.slice(-16);
      db.prepare(
        `INSERT INTO catalog_org_state(space_id, collection_id, resource_id, field, value_json, revision, op_id, updated_at, conflict_versions_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(space_id, collection_id, resource_id, field) DO UPDATE SET
           value_json = excluded.value_json,
           revision = excluded.revision,
           op_id = excluded.op_id,
           updated_at = excluded.updated_at,
           conflict_versions_json = excluded.conflict_versions_json`,
      ).run(
        spaceId,
        input.collectionId,
        input.resourceId,
        input.field,
        JSON.stringify(input.value),
        incomingRev,
        opId,
        ts,
        JSON.stringify(trimmedConflicts),
      );
      ensurePartition(`catalog:${spaceId}:org`, 'org', 0);
      bumpCatalogRevision();
      return {
        collectionId: input.collectionId,
        resourceId: input.resourceId,
        field: input.field,
        value: input.value,
        revision: incomingRev,
        opId,
        updatedAt: ts,
        conflictVersions: trimmedConflicts,
        changed: true,
      };
    });
  };

  const projectSessionRow = (row: {
    sid: string;
    project_id: string;
    location_id: string;
    parent_sid: string | null;
    fork_source_sid: string | null;
    title: string;
    source_device_name: string | null;
    writer_device_id: string;
    writer_gateway_id: string;
    writer_runtime_id: string;
    writer_epoch: number;
    content_revision: number;
    last_settled_turn: string | null;
    activity_updated_at: number;
    created_at: number;
    updated_at: number;
    archived_at: number;
    partition_scope: string;
    replica_refs_json: string;
    read_only: number;
  }): CatalogSessionRow => {
    const org = readOrgFieldsForResource('sessions', row.sid);
    const pinnedAt = typeof org.get('pinned_at') === 'number' ? (org.get('pinned_at') as number) : undefined;
    const sortPosition = typeof org.get('sort_position') === 'number' ? (org.get('sort_position') as number) : undefined;
    const taskArchivedAt = typeof org.get('task_archived_at') === 'number' ? (org.get('task_archived_at') as number) : undefined;
    const projectArchivedAt =
      typeof org.get('project_archived_at') === 'number' ? (org.get('project_archived_at') as number) : undefined;
    const readWatermark = typeof org.get('read_watermark') === 'number' ? (org.get('read_watermark') as number) : 0;
    const manualUnread = org.get('manual_unread') === true;
    const replicaRefs = JSON.parse(row.replica_refs_json) as string[];
    const hasReplica = Boolean(
      db
        .prepare(`SELECT 1 FROM catalog_session_replica WHERE space_id = ? AND sid = ? AND writer_epoch = ? AND verified = 1
          UNION ALL SELECT 1 FROM catalog_body_page WHERE space_id = ? AND sid = ? AND writer_epoch = ? AND before_key = '' LIMIT 1`)
        .get(spaceId, row.sid, row.writer_epoch, spaceId, row.sid, row.writer_epoch),
    );
    const resolvedName =
      row.source_device_name ?? options.resolveDeviceName?.(row.writer_device_id, row.writer_gateway_id) ?? undefined;
    return {
      sid: row.sid,
      spaceId,
      projectId: row.project_id,
      locationId: row.location_id,
      ...(row.parent_sid ? { parentSid: row.parent_sid } : {}),
      ...(row.fork_source_sid ? { forkSourceSid: row.fork_source_sid } : {}),
      title: row.title,
      ...(resolvedName ? { sourceDeviceName: resolvedName } : {}),
      writer: {
        deviceId: row.writer_device_id,
        gatewayId: row.writer_gateway_id,
        runtimeId: row.writer_runtime_id,
        epoch: row.writer_epoch,
      },
      contentRevision: row.content_revision,
      ...(row.last_settled_turn ? { lastSettledTurn: row.last_settled_turn } : {}),
      activityUpdatedAt: row.activity_updated_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archivedAt: row.archived_at,
      ...(pinnedAt ? { pinnedAt } : {}),
      ...(sortPosition !== undefined ? { sortPosition } : {}),
      ...(taskArchivedAt ? { taskArchivedAt } : {}),
      ...(projectArchivedAt ? { projectArchivedAt } : {}),
      readWatermark,
      manualUnread,
      hasReplica,
      replicaRefs,
      partitionScope: row.partition_scope,
      ...(row.read_only ? { readOnly: true } : {}),
      anchor: makeSessionAnchor(row.activity_updated_at, row.sid),
    };
  };

  const getSession = (sid: string, includeHiddenOrDeleted = false): CatalogSessionRow | null => {
    const row = db
      .prepare(
        `SELECT * FROM catalog_session_link
         WHERE space_id = ? AND sid = ? ${includeHiddenOrDeleted ? '' : 'AND deleted_at IS NULL AND hidden = 0'}`,
      )
      .get<Parameters<typeof projectSessionRow>[0]>(spaceId, sid);
    return row ? projectSessionRow(row) : null;
  };

  const upsertSessionLink = (input: {
    readonly sid: string;
    readonly projectId: string;
    readonly locationId: string;
    readonly parentSid?: string;
    readonly forkSourceSid?: string;
    readonly title: string;
    readonly sourceDeviceName?: string;
    readonly writer: InstanceRef & { readonly epoch: number };
    readonly contentRevision: number;
    readonly lastSettledTurn?: string;
    readonly activityUpdatedAt: number;
    readonly createdAt: number;
    readonly updatedAt: number;
    readonly archivedAt?: number;
    readonly partitionScope?: string;
    readonly replicaRefs?: readonly string[];
    readonly readOnly?: boolean;
    readonly enforceWriterMonotonicity?: boolean;
  }): {
    readonly session: CatalogSessionRow;
    readonly accepted: boolean;
    readonly reason?: string;
    readonly created: boolean;
    readonly changed: boolean;
  } => {
    return db.transaction(() => {
      const existing = db
        .prepare('SELECT * FROM catalog_session_link WHERE space_id = ? AND sid = ?')
        .get<Parameters<typeof projectSessionRow>[0] & { deleted_at: number | null; hidden: number }>(spaceId, input.sid);

      if (existing) {
        if (existing.deleted_at !== null) {
          return { session: projectSessionRow(existing), accepted: false, reason: 'session_deleted', created: false, changed: false };
        }
        if (input.enforceWriterMonotonicity !== false) {
          if (input.writer.epoch < existing.writer_epoch) {
            return { session: projectSessionRow(existing), accepted: false, reason: 'stale_writer_epoch', created: false, changed: false };
          }
          if (
            input.writer.epoch === existing.writer_epoch &&
            (input.writer.deviceId !== existing.writer_device_id ||
              input.writer.gatewayId !== existing.writer_gateway_id ||
              input.writer.runtimeId !== existing.writer_runtime_id)
          ) {
            return { session: projectSessionRow(existing), accepted: false, reason: 'non_writer_instance', created: false, changed: false };
          }
          if (input.writer.epoch === existing.writer_epoch && input.contentRevision < existing.content_revision) {
            return {
              session: projectSessionRow(existing),
              accepted: false,
              reason: 'stale_content_revision',
              created: false,
              changed: false,
            };
          }
        }

        const nextParent = input.parentSid ?? existing.parent_sid;
        const nextFork = input.forkSourceSid ?? existing.fork_source_sid;
        const nextDevName = input.sourceDeviceName ?? existing.source_device_name;
        const nextTurn = input.lastSettledTurn ?? existing.last_settled_turn;
        const nextActivity = Math.max(existing.activity_updated_at, input.activityUpdatedAt);
        const nextUpdated = Math.max(existing.updated_at, input.updatedAt);
        const nextArchived = input.archivedAt ?? existing.archived_at;
        const nextReplicaRefsJson = input.replicaRefs ? JSON.stringify(input.replicaRefs) : existing.replica_refs_json;
        const nextReadOnly = input.readOnly ? 1 : 0;

        const unchanged =
          existing.project_id === input.projectId &&
          existing.location_id === input.locationId &&
          existing.parent_sid === nextParent &&
          existing.fork_source_sid === nextFork &&
          existing.title === input.title &&
          existing.source_device_name === nextDevName &&
          existing.writer_device_id === input.writer.deviceId &&
          existing.writer_gateway_id === input.writer.gatewayId &&
          existing.writer_runtime_id === input.writer.runtimeId &&
          existing.writer_epoch === input.writer.epoch &&
          existing.content_revision === input.contentRevision &&
          existing.last_settled_turn === nextTurn &&
          existing.activity_updated_at === nextActivity &&
          existing.updated_at === nextUpdated &&
          existing.archived_at === nextArchived &&
          existing.replica_refs_json === nextReplicaRefsJson &&
          existing.read_only === nextReadOnly &&
          existing.hidden === 0;

        if (unchanged) {
          return { session: projectSessionRow(existing), accepted: true, created: false, changed: false };
        }

        // Editing title or updating metadata never migrates partition_scope!
        db.prepare(
          `UPDATE catalog_session_link SET
             project_id = ?,
             location_id = ?,
             parent_sid = ?,
             fork_source_sid = ?,
             title = ?,
             source_device_name = ?,
             writer_device_id = ?,
             writer_gateway_id = ?,
             writer_runtime_id = ?,
             writer_epoch = ?,
             content_revision = ?,
             last_settled_turn = ?,
             activity_updated_at = ?,
             updated_at = ?,
             archived_at = ?,
             replica_refs_json = ?,
             read_only = ?,
             hidden = 0
           WHERE space_id = ? AND sid = ?`,
        ).run(
          input.projectId,
          input.locationId,
          nextParent,
          nextFork,
          input.title,
          nextDevName,
          input.writer.deviceId,
          input.writer.gatewayId,
          input.writer.runtimeId,
          input.writer.epoch,
          input.contentRevision,
          nextTurn,
          nextActivity,
          nextUpdated,
          nextArchived,
          nextReplicaRefsJson,
          nextReadOnly,
          spaceId,
          input.sid,
        );
        bumpCatalogRevision();
        return { session: getSession(input.sid, true)!, accepted: true, created: false, changed: true };
      }

      const partitionScope = input.partitionScope ?? allocateSessionPartition();
      ensurePartition(partitionScope, 'sessions', Number(/:(\d+)$/.exec(partitionScope)?.[1] ?? 0));
      db.prepare(
        `INSERT INTO catalog_session_link(
           space_id, sid, project_id, location_id, parent_sid, fork_source_sid, title, source_device_name,
           writer_device_id, writer_gateway_id, writer_runtime_id, writer_epoch, content_revision,
           last_settled_turn, activity_updated_at, created_at, updated_at, archived_at,
           partition_scope, replica_refs_json, read_only, hidden, deleted_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)`,
      ).run(
        spaceId,
        input.sid,
        input.projectId,
        input.locationId,
        input.parentSid ?? null,
        input.forkSourceSid ?? null,
        input.title,
        input.sourceDeviceName ?? null,
        input.writer.deviceId,
        input.writer.gatewayId,
        input.writer.runtimeId,
        input.writer.epoch,
        input.contentRevision,
        input.lastSettledTurn ?? null,
        input.activityUpdatedAt,
        input.createdAt,
        input.updatedAt,
        input.archivedAt ?? 0,
        partitionScope,
        JSON.stringify(input.replicaRefs ?? []),
        input.readOnly ? 1 : 0,
      );
      incrementPartitionKeyCount(partitionScope);
      bumpCatalogRevision();
      return { session: getSession(input.sid, true)!, accepted: true, created: true, changed: true };
    });
  };

  // ---- Paged Queries (Stable Anchors) ----

  const queryProjectsPage = (input: {
    readonly afterAnchor?: string;
    readonly limit?: number;
    readonly includeArchived?: boolean;
  }): { readonly items: CatalogProjectRow[]; readonly nextAnchor?: string } => {
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    const parsed = input.afterAnchor ? parseProjectAnchor(input.afterAnchor) : null;
    const rows = db
      .prepare(
        `SELECT project_id FROM catalog_project
         WHERE space_id = ? AND deleted_at IS NULL
           ${input.includeArchived ? '' : 'AND archived_at = 0'}
           ${parsed ? 'AND (updated_at < ? OR (updated_at = ? AND project_id < ?))' : ''}
         ORDER BY updated_at DESC, project_id DESC
         LIMIT ?`,
      )
      .all<{ project_id: string }>(
        ...(parsed
          ? [spaceId, parsed.updatedAt, parsed.updatedAt, parsed.projectId, limit + 1]
          : [spaceId, limit + 1]),
      );
    const hasMore = rows.length > limit;
    const slice = rows.slice(0, limit);
    const items = slice.map((r) => getProject(r.project_id)!).filter(Boolean);
    const nextAnchor = hasMore && items.length > 0 ? items[items.length - 1]!.anchor : undefined;
    return { items, ...(nextAnchor ? { nextAnchor } : {}) };
  };

  const querySessionsPage = (input: {
    readonly collection: 'sessions' | 'archives' | 'tasks';
    readonly projectId?: string;
    readonly parentSid?: string | null;
    readonly includeChildren?: boolean;
    readonly includeArchived?: boolean;
    readonly afterAnchor?: string;
    readonly limit?: number;
  }): { readonly items: CatalogSessionRow[]; readonly nextAnchor?: string } => {
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    const parsed = input.afterAnchor ? parseSessionAnchor(input.afterAnchor) : null;
    const conditions: string[] = ['space_id = ?', 'deleted_at IS NULL', 'hidden = 0'];
    const params: unknown[] = [spaceId];

    if (input.projectId) {
      conditions.push('project_id = ?');
      params.push(input.projectId);
    }
    if (input.parentSid !== undefined) {
      if (input.parentSid === null) {
        conditions.push('parent_sid IS NULL');
      } else {
        conditions.push('parent_sid = ?');
        params.push(input.parentSid);
      }
    } else if (!input.includeChildren && input.collection !== 'archives') {
      conditions.push('parent_sid IS NULL');
    }

    if (input.collection === 'archives') {
      conditions.push('archived_at > 0');
    } else if (input.collection === 'sessions' && !input.includeArchived) {
      conditions.push('archived_at = 0');
    }

    if (parsed) {
      conditions.push('(activity_updated_at < ? OR (activity_updated_at = ? AND sid < ?))');
      params.push(parsed.activityUpdatedAt, parsed.activityUpdatedAt, parsed.sid);
    }

    // Fetch slightly more when collection === 'tasks' because task_archived_at lives in catalog_org_state
    const sqlLimit = input.collection === 'tasks' ? limit * 3 + 1 : limit + 1;
    const rows = db
      .prepare(
        `SELECT * FROM catalog_session_link
         WHERE ${conditions.join(' AND ')}
         ORDER BY activity_updated_at DESC, sid DESC
         LIMIT ?`,
      )
      .all<Parameters<typeof projectSessionRow>[0]>(...params, sqlLimit);

    const projected = rows.map(projectSessionRow).filter((row) => {
      if (input.collection === 'tasks') {
        return Boolean(row.taskArchivedAt && row.taskArchivedAt > 0);
      }
      return true;
    });

    const hasMore = projected.length > limit;
    const items = projected.slice(0, limit);
    const nextAnchor = hasMore && items.length > 0 ? items[items.length - 1]!.anchor : undefined;
    return { items, ...(nextAnchor ? { nextAnchor } : {}) };
  };

  const computeReplicaDigest = (chunks: readonly unknown[]): string =>
    crypto.createHash('sha256').update(JSON.stringify(chunks)).digest('hex');

  const getSealCheck = (sid: string): {
    readonly writerEpoch: number;
    readonly checkedRevision: number;
    readonly checkedUpdatedAt: number;
    readonly sealDirty: boolean;
    readonly dirtySeq: number;
  } | null => {
    const row = db.prepare(
      `SELECT writer_epoch, checked_revision, checked_updated_at, seal_dirty, dirty_seq
       FROM catalog_seal_state WHERE space_id = ? AND sid = ?`,
    ).get<{
      writer_epoch: number;
      checked_revision: number;
      checked_updated_at: number;
      seal_dirty: number;
      dirty_seq: number;
    }>(spaceId, sid);
    if (!row) return null;
    return {
      writerEpoch: row.writer_epoch,
      checkedRevision: row.checked_revision,
      checkedUpdatedAt: row.checked_updated_at,
      sealDirty: row.seal_dirty !== 0,
      dirtySeq: row.dirty_seq,
    };
  };

  const markSealDirty = (sid: string, writerEpoch: number): void => {
    db.prepare(
      `INSERT INTO catalog_seal_state(space_id, sid, writer_epoch, checked_revision, checked_updated_at, seal_dirty, dirty_seq)
       VALUES (?, ?, ?, 0, 0, 1, 1)
       ON CONFLICT(space_id, sid) DO UPDATE SET
         writer_epoch = excluded.writer_epoch,
         seal_dirty = 1,
         dirty_seq = catalog_seal_state.dirty_seq + 1`,
    ).run(spaceId, sid, writerEpoch);
  };

  const markSealChecked = (
    session: Pick<CatalogSessionRow, 'sid' | 'writer' | 'contentRevision' | 'updatedAt'>,
  ): void => {
    db.prepare(
      `INSERT INTO catalog_seal_state(space_id, sid, writer_epoch, checked_revision, checked_updated_at, seal_dirty, dirty_seq)
       VALUES (?, ?, ?, ?, ?, 0, 1)
       ON CONFLICT(space_id, sid) DO UPDATE SET
         writer_epoch = excluded.writer_epoch,
         checked_revision = CASE
           WHEN catalog_seal_state.writer_epoch = excluded.writer_epoch
             THEN MAX(catalog_seal_state.checked_revision, excluded.checked_revision)
           ELSE excluded.checked_revision
         END,
         checked_updated_at = CASE
           WHEN catalog_seal_state.writer_epoch = excluded.writer_epoch
             THEN MAX(catalog_seal_state.checked_updated_at, excluded.checked_updated_at)
           ELSE excluded.checked_updated_at
         END,
         seal_dirty = 0,
         dirty_seq = catalog_seal_state.dirty_seq + 1`,
    ).run(spaceId, session.sid, session.writer.epoch, session.contentRevision, session.updatedAt);
  };

  const adoptTurnSeal = (
    session: CatalogSessionRow,
    seal: string | null,
    expectedDirtySeq: number,
  ): { readonly session: CatalogSessionRow | null; readonly retry: boolean } => db.transaction(() => {
    const current = db.prepare(
      `SELECT writer_epoch, writer_device_id, writer_gateway_id, content_revision, last_settled_turn, updated_at, hidden, deleted_at
       FROM catalog_session_link WHERE space_id = ? AND sid = ?`,
    ).get<{
      writer_epoch: number;
      writer_device_id: string;
      writer_gateway_id: string;
      content_revision: number;
      last_settled_turn: string | null;
      updated_at: number;
      hidden: number;
      deleted_at: number | null;
    }>(spaceId, session.sid);
    if (
      !current ||
      current.hidden !== 0 ||
      current.deleted_at !== null ||
      current.writer_epoch !== session.writer.epoch ||
      current.writer_device_id !== session.writer.deviceId ||
      current.writer_gateway_id !== session.writer.gatewayId
    ) {
      return { session: null, retry: false };
    }
    const expectedPrev = session.lastSettledTurn ?? null;
    if (current.last_settled_turn !== expectedPrev) {
      const state = getSealCheck(session.sid);
      return { session: null, retry: Boolean(state?.sealDirty) };
    }
    let updated: CatalogSessionRow | null = null;
    let finalRevision = current.content_revision;
    if (seal && seal !== current.last_settled_turn) {
      finalRevision = current.content_revision + 1;
      const res = db.prepare(
        `UPDATE catalog_session_link SET last_settled_turn = ?, content_revision = ?
         WHERE space_id = ? AND sid = ? AND writer_epoch = ? AND writer_device_id = ? AND writer_gateway_id = ?
           AND hidden = 0 AND deleted_at IS NULL AND (last_settled_turn IS ?)`,
      ).run(
        seal,
        finalRevision,
        spaceId,
        session.sid,
        session.writer.epoch,
        session.writer.deviceId,
        session.writer.gatewayId,
        expectedPrev,
      );
      if (res.changes > 0) {
        bumpCatalogRevision();
        updated = getSession(session.sid);
      }
    }
    const existingState = getSealCheck(session.sid);
    const stillDirty = existingState !== null && existingState.dirtySeq !== expectedDirtySeq ? 1 : 0;
    const nextDirtySeq = existingState?.dirtySeq ?? expectedDirtySeq;
    db.prepare(
      `INSERT INTO catalog_seal_state(space_id, sid, writer_epoch, checked_revision, checked_updated_at, seal_dirty, dirty_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(space_id, sid) DO UPDATE SET
         writer_epoch = excluded.writer_epoch,
         checked_revision = excluded.checked_revision,
         checked_updated_at = excluded.checked_updated_at,
         seal_dirty = excluded.seal_dirty,
         dirty_seq = excluded.dirty_seq`,
    ).run(spaceId, session.sid, current.writer_epoch, finalRevision, current.updated_at, stillDirty, nextDirtySeq);
    return { session: updated, retry: stillDirty === 1 };
  });


  const storeVerifiedReplica = (input: {
    readonly sid: string;
    readonly writerEpoch: number;
    readonly coveredRevision: number;
    readonly coveredThroughTurn?: string;
    readonly manifestDigest?: string;
    readonly chunks: readonly unknown[];
    readonly replicaRefId: string;
  }): { readonly ok: boolean; readonly code?: string; readonly manifestDigest?: string } => {
    const computed = computeReplicaDigest(input.chunks);
    if (input.manifestDigest && input.manifestDigest !== computed) {
      return { ok: false, code: 'replica_digest_mismatch' };
    }
    return db.transaction(() => {
      const session = db
        .prepare(`SELECT writer_epoch, writer_device_id, replica_refs_json FROM catalog_session_link
          WHERE space_id = ? AND sid = ? AND deleted_at IS NULL AND hidden = 0`)
        .get<{ writer_epoch: number; writer_device_id: string; replica_refs_json: string }>(spaceId, input.sid);
      if (!session) return { ok: false, code: 'not_found' };
      if (session.writer_epoch !== input.writerEpoch || getPolicyState().revokedDevices.has(session.writer_device_id)) {
        return { ok: false, code: 'invalid_writer' };
      }
      const previous = db.prepare(`SELECT covered_revision, manifest_digest, covered_through_turn FROM catalog_session_replica
        WHERE space_id = ? AND sid = ? AND writer_epoch = ? AND verified = 1`)
        .get<{ covered_revision: number; manifest_digest: string; covered_through_turn: string | null }>(spaceId, input.sid, input.writerEpoch);
      if (!Number.isSafeInteger(input.coveredRevision) || input.coveredRevision < (previous?.covered_revision ?? 0)) {
        return { ok: false, code: 'stale_replica' };
      }
      if (previous?.covered_revision === input.coveredRevision) {
        return previous.manifest_digest === computed && previous.covered_through_turn === (input.coveredThroughTurn ?? null)
          ? { ok: true, manifestDigest: computed } : { ok: false, code: 'replica_conflict' };
      }
      const ts = now();
      db.prepare(
        `INSERT INTO catalog_session_replica(
           space_id, sid, writer_epoch, covered_revision, covered_through_turn, manifest_digest, verified, chunks_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(space_id, sid) DO UPDATE SET
           writer_epoch = excluded.writer_epoch,
           covered_revision = excluded.covered_revision,
           covered_through_turn = excluded.covered_through_turn,
           manifest_digest = excluded.manifest_digest,
           verified = 1,
           chunks_json = excluded.chunks_json,
           updated_at = excluded.updated_at`,
      ).run(
        spaceId,
        input.sid,
        input.writerEpoch,
        input.coveredRevision,
        input.coveredThroughTurn ?? null,
        computed,
        JSON.stringify(input.chunks),
        ts,
      );
      const refs = new Set<string>(JSON.parse(session.replica_refs_json) as string[]);
      refs.add(input.replicaRefId);
      db.prepare('UPDATE catalog_session_link SET replica_refs_json = ?, updated_at = ? WHERE space_id = ? AND sid = ?')
        .run(JSON.stringify([...refs]), ts, spaceId, input.sid);
      bumpCatalogRevision();
      return { ok: true, manifestDigest: computed };
    });
  };

  const getVerifiedReplica = (sid: string): {
    readonly sid: string;
    readonly writerEpoch: number;
    readonly coveredRevision: number;
    readonly coveredThroughTurn?: string;
    readonly manifestDigest: string;
    readonly chunks: readonly unknown[];
    readonly updatedAt: number;
  } | null => {
    const row = db
      .prepare(`SELECT r.* FROM catalog_session_replica r JOIN catalog_session_link s USING (space_id, sid, writer_epoch)
        WHERE r.space_id = ? AND r.sid = ? AND verified = 1 AND s.deleted_at IS NULL AND s.hidden = 0`)
      .get<{
        sid: string;
        writer_epoch: number;
        covered_revision: number;
        covered_through_turn: string | null;
        manifest_digest: string;
        chunks_json: string;
        updated_at: number;
      }>(spaceId, sid);
    if (!row) return null;
    const chunks = JSON.parse(row.chunks_json) as unknown[];
    if (computeReplicaDigest(chunks) !== row.manifest_digest) {
      return null;
    }
    return {
      sid: row.sid,
      writerEpoch: row.writer_epoch,
      coveredRevision: row.covered_revision,
      ...(row.covered_through_turn ? { coveredThroughTurn: row.covered_through_turn } : {}),
      manifestDigest: row.manifest_digest,
      chunks,
      updatedAt: row.updated_at,
    };
  };

  const getCommandReceipt = (
    scopeKind: 'session' | 'project',
    resourceId: string,
    commandId: string,
  ): CommandReceiptRecord | null => {
    const row = db
      .prepare(
        `SELECT * FROM catalog_command_receipt
         WHERE space_id = ? AND scope_kind = ? AND resource_id = ? AND command_id = ?`,
      )
      .get<{
        scope_kind: 'session' | 'project';
        resource_id: string;
        command_id: string;
        target_device_id: string;
        target_gateway_id: string;
        target_runtime_id: string;
        request_digest: string;
        native_input_id: string;
        writer_epoch: number;
        kind: CommandKind;
        pending_id: string | null;
        status: CommandReceiptStatus;
        result_json: string | null;
        error_code: string | null;
        created_at: number;
        updated_at: number;
      }>(spaceId, scopeKind, resourceId, commandId);
    if (!row) return null;
    return {
      spaceId,
      scopeKind: row.scope_kind,
      resourceId: row.resource_id,
      commandId: row.command_id,
      target: {
        deviceId: row.target_device_id,
        gatewayId: row.target_gateway_id,
        runtimeId: row.target_runtime_id,
      },
      requestDigest: row.request_digest,
      nativeInputId: row.native_input_id,
      writerEpoch: row.writer_epoch,
      kind: row.kind,
      ...(row.pending_id ? { pendingId: row.pending_id } : {}),
      status: row.status,
      ...(row.result_json ? { result: JSON.parse(row.result_json) as Record<string, unknown> } : {}),
      ...(row.error_code ? { errorCode: row.error_code } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  };

  const reserveCommandReceipt = (input: {
    readonly scopeKind: 'session' | 'project';
    readonly resourceId: string;
    readonly commandId: string;
    readonly target: InstanceRef;
    readonly requestDigest: string;
    readonly nativeInputId: string;
    readonly writerEpoch: number;
    readonly kind: CommandKind;
    readonly pendingId?: string;
  }): {
    readonly outcome: 'reserved' | 'duplicate' | 'conflict';
    readonly reason?: string;
    readonly receipt?: CommandReceiptRecord;
  } => {
    return db.transaction(() => {
      const existing = getCommandReceipt(input.scopeKind, input.resourceId, input.commandId);
      if (existing) {
        if (existing.requestDigest !== input.requestDigest) {
          return { outcome: 'conflict', reason: 'command_digest_mismatch', receipt: existing };
        }
        return { outcome: 'duplicate', receipt: existing };
      }

      // Single-winner guard for pending approvals/questions within the same (sid, writerEpoch, pendingId)
      if (input.pendingId && (input.kind === 'approval' || input.kind === 'question')) {
        const winner = db
          .prepare(
            `SELECT command_id FROM catalog_command_receipt
             WHERE space_id = ? AND scope_kind = ? AND resource_id = ? AND writer_epoch = ? AND pending_id = ?
               AND status IN ('pending', 'accepted', 'completed')
             LIMIT 1`,
          )
          .get<{ command_id: string }>(
            spaceId,
            input.scopeKind,
            input.resourceId,
            input.writerEpoch,
            input.pendingId,
          );
        if (winner) {
          const existingWinner = getCommandReceipt(input.scopeKind, input.resourceId, winner.command_id);
          return { outcome: 'conflict', reason: 'pending_already_answered', receipt: existingWinner ?? undefined };
        }
      }

      const ts = now();
      db.prepare(
        `INSERT INTO catalog_command_receipt(
           space_id, scope_kind, resource_id, command_id, target_device_id, target_gateway_id, target_runtime_id,
           request_digest, native_input_id, writer_epoch, kind, pending_id, status, result_json, error_code, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?)`,
      ).run(
        spaceId,
        input.scopeKind,
        input.resourceId,
        input.commandId,
        input.target.deviceId,
        input.target.gatewayId,
        input.target.runtimeId,
        input.requestDigest,
        input.nativeInputId,
        input.writerEpoch,
        input.kind,
        input.pendingId ?? null,
        ts,
        ts,
      );
      return {
        outcome: 'reserved',
        receipt: getCommandReceipt(input.scopeKind, input.resourceId, input.commandId)!,
      };
    });
  };

  const updateCommandReceipt = (input: {
    readonly scopeKind: 'session' | 'project';
    readonly resourceId: string;
    readonly commandId: string;
    readonly status: CommandReceiptStatus;
    readonly result?: Record<string, unknown>;
    readonly errorCode?: string;
  }): CommandReceiptRecord | null => {
    return db.transaction(() => {
      db.prepare(
        `UPDATE catalog_command_receipt
         SET status = ?, result_json = COALESCE(?, result_json), error_code = ?, updated_at = ?
         WHERE space_id = ? AND scope_kind = ? AND resource_id = ? AND command_id = ?`,
      ).run(
        input.status,
        input.result ? JSON.stringify(input.result) : null,
        input.errorCode ?? null,
        now(),
        spaceId,
        input.scopeKind,
        input.resourceId,
        input.commandId,
      );
      return getCommandReceipt(input.scopeKind, input.resourceId, input.commandId);
    });
  };

  const listPendingReceipts = (): CommandReceiptRecord[] => {
    const rows = db
      .prepare(
        `SELECT scope_kind, resource_id, command_id FROM catalog_command_receipt
         WHERE space_id = ? AND status = 'pending' ORDER BY created_at ASC`,
      )
      .all<{ scope_kind: 'session' | 'project'; resource_id: string; command_id: string }>(spaceId);
    return rows
      .map((r) => getCommandReceipt(r.scope_kind, r.resource_id, r.command_id))
      .filter((r): r is CommandReceiptRecord => r !== null);
  };

  const getHandover = (
    sid: string,
    writerEpoch: number,
  ): {
    readonly state: 'frozen' | 'retired' | 'activated';
    readonly handoverToken?: string;
    readonly target?: InstanceRef;
    readonly stateDigest?: string;
    readonly worktreeRef?: string;
    readonly updatedAt: number;
  } | null => {
    const row = db
      .prepare('SELECT * FROM catalog_handover WHERE space_id = ? AND sid = ? AND writer_epoch = ?')
      .get<{
        state: 'frozen' | 'retired' | 'activated';
        handover_token: string | null;
        target_device_id: string | null;
        target_gateway_id: string | null;
        target_runtime_id: string | null;
        state_digest: string | null;
        worktree_ref: string | null;
        updated_at: number;
      }>(spaceId, sid, writerEpoch);
    if (!row) return null;
    return {
      state: row.state,
      ...(row.handover_token ? { handoverToken: row.handover_token } : {}),
      ...(row.target_device_id && row.target_gateway_id && row.target_runtime_id
        ? {
            target: {
              deviceId: row.target_device_id,
              gatewayId: row.target_gateway_id,
              runtimeId: row.target_runtime_id,
            },
          }
        : {}),
      ...(row.state_digest ? { stateDigest: row.state_digest } : {}),
      ...(row.worktree_ref ? { worktreeRef: row.worktree_ref } : {}),
      updatedAt: row.updated_at,
    };
  };

  const saveHandover = (input: {
    readonly sid: string;
    readonly writerEpoch: number;
    readonly state: 'frozen' | 'retired' | 'activated';
    readonly handoverToken?: string;
    readonly target?: InstanceRef;
    readonly stateDigest?: string;
    readonly worktreeRef?: string;
  }) => {
    return db.transaction(() => {
      const existing = getHandover(input.sid, input.writerEpoch);
      // Retirement is irreversible and keeps its unique handoverToken across retries!
      if (existing?.state === 'retired') {
        return existing;
      }
      const token = input.handoverToken ?? existing?.handoverToken ?? null;
      const ts = now();
      db.prepare(
        `INSERT INTO catalog_handover(
           space_id, sid, writer_epoch, state, handover_token, target_device_id, target_gateway_id, target_runtime_id,
           state_digest, worktree_ref, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(space_id, sid, writer_epoch) DO UPDATE SET
           state = excluded.state,
           handover_token = COALESCE(catalog_handover.handover_token, excluded.handover_token),
           target_device_id = COALESCE(excluded.target_device_id, catalog_handover.target_device_id),
           target_gateway_id = COALESCE(excluded.target_gateway_id, catalog_handover.target_gateway_id),
           target_runtime_id = COALESCE(excluded.target_runtime_id, catalog_handover.target_runtime_id),
           state_digest = COALESCE(excluded.state_digest, catalog_handover.state_digest),
           worktree_ref = COALESCE(excluded.worktree_ref, catalog_handover.worktree_ref),
           updated_at = excluded.updated_at`,
      ).run(
        spaceId,
        input.sid,
        input.writerEpoch,
        input.state,
        token,
        input.target?.deviceId ?? null,
        input.target?.gatewayId ?? null,
        input.target?.runtimeId ?? null,
        input.stateDigest ?? null,
        input.worktreeRef ?? null,
        ts,
      );
      return getHandover(input.sid, input.writerEpoch)!;
    });
  };

  const listKnownSources = (): Array<{ readonly deviceId: string; readonly gatewayId: string; readonly sourceDeviceName?: string }> => {
    const rows = db
      .prepare(
        `SELECT DISTINCT writer_device_id, writer_gateway_id, source_device_name
         FROM catalog_session_link
         WHERE space_id = ? AND deleted_at IS NULL AND hidden = 0 AND read_only = 0
         ORDER BY writer_gateway_id ASC`,
      )
      .all<{ writer_device_id: string; writer_gateway_id: string; source_device_name: string | null }>(spaceId);
    const bySource = new Map<string, { deviceId: string; gatewayId: string; sourceDeviceName?: string }>();
    for (const row of rows) {
      const sourceKey = `${row.writer_device_id}\0${row.writer_gateway_id}`;
      if (!bySource.has(sourceKey)) {
        const resolved = row.source_device_name ?? options.resolveDeviceName?.(row.writer_device_id, row.writer_gateway_id);
        bySource.set(sourceKey, {
          deviceId: row.writer_device_id,
          gatewayId: row.writer_gateway_id,
          ...(resolved ? { sourceDeviceName: resolved } : {}),
        });
      }
    }
    return [...bySource.values()];
  };

  const findSidByNativeSessionId = (nativeSessionId: string): string | null => {
    const row = db
      .prepare('SELECT sid FROM catalog_source_map WHERE space_id = ? AND native_session_id = ? LIMIT 1')
      .get<{ sid: string }>(spaceId, nativeSessionId);
    return row?.sid ?? null;
  };

  const listLocalProjectsForInstance = (deviceId: string, gatewayId: string): CatalogProjectRow[] => {
    const rows = db
      .prepare(
        `SELECT DISTINCT project_id FROM catalog_location
         WHERE space_id = ? AND device_id = ? AND gateway_id = ? AND deleted_at IS NULL`,
      )
      .all<{ project_id: string }>(spaceId, deviceId, gatewayId);
    return rows.map((r) => getProject(r.project_id)).filter((p): p is CatalogProjectRow => p !== null);
  };

  const listLocalSessionsForInstance = (deviceId: string, gatewayId: string): CatalogSessionRow[] => {
    const rows = db
      .prepare(
        `SELECT * FROM catalog_session_link
         WHERE space_id = ? AND writer_device_id = ? AND writer_gateway_id = ? AND deleted_at IS NULL AND hidden = 0`,
      )
      .all<Parameters<typeof projectSessionRow>[0]>(spaceId, deviceId, gatewayId);
    return rows.map(projectSessionRow);
  };

  const PENDING_PARENT_LINKS_KEY = 'pending_parent_links_v1';

  const listPendingParentLinks = (): Array<{
    readonly sid: string;
    readonly parentNativeId: string;
    readonly workspaceKey: string;
    readonly dirLabel: string;
  }> => {
    const raw = getMeta(PENDING_PARENT_LINKS_KEY);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (item): item is { sid: string; parentNativeId: string; workspaceKey: string; dirLabel: string } =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as Record<string, unknown>).sid === 'string' &&
          typeof (item as Record<string, unknown>).parentNativeId === 'string' &&
          typeof (item as Record<string, unknown>).workspaceKey === 'string' &&
          typeof (item as Record<string, unknown>).dirLabel === 'string',
      );
    } catch {
      return [];
    }
  };

  const savePendingParentLinks = (
    links: ReadonlyArray<{
      readonly sid: string;
      readonly parentNativeId: string;
      readonly workspaceKey: string;
      readonly dirLabel: string;
    }>,
  ): void => {
    if (links.length === 0) {
      db.prepare('DELETE FROM catalog_meta WHERE space_id = ? AND key = ?').run(spaceId, PENDING_PARENT_LINKS_KEY);
      return;
    }
    setMeta(PENDING_PARENT_LINKS_KEY, JSON.stringify(links));
  };

  return {
    db,
    spaceId,
    getMeta,
    setMeta,
    getCatalogRevision,
    bumpCatalogRevision,
    getPolicyState,
    setDeviceGrant,
    revokeDevice,
    setFleetAccessOverride,
    bumpPolicyRevision,
    ensurePartition,
    allocateSessionPartition,
    updatePartitionVector,
    getPartitionCoverage,
    setDirectoryPartial,
    listPartialDirectories,
    getPublishedFingerprint,
    markPublished,
    clearPublished,
    listPublishedEntities,
    listLocalProjectsForInstance,
    listLocalSessionsForInstance,
    listPendingParentLinks,
    savePendingParentLinks,
    getProject,
    localPreviewRoot(locationId: string, deviceId: string, gatewayId: string) {
      return db.prepare(`SELECT l.workspace_ref, l.project_id FROM catalog_location l JOIN catalog_project p
        ON p.space_id=l.space_id AND p.project_id=l.project_id
        WHERE l.space_id=? AND l.location_id=? AND l.device_id=? AND l.gateway_id=?
        AND l.deleted_at IS NULL AND p.deleted_at IS NULL AND p.archived_at=0`)
        .get<{ workspace_ref: string; project_id: string }>(spaceId, locationId, deviceId, gatewayId);
    },
    renameProject,
    inspectSessionForRename,
    renameSession,
    hideSession,
    deleteSession,
    registerProjectAndLocation,
    resolveOrCreateSourceMap,
    getSourceMapBySid,
    findSidByNativeSessionId,
    sessionChildren(sid: string, nativeId?: string) {
      return db.prepare(`SELECT m.native_session_id AS nativeId, s.sid, s.title, s.writer_epoch AS epoch
        FROM catalog_session_link s JOIN catalog_source_map m ON s.space_id=m.space_id AND s.sid=m.sid
        WHERE s.space_id=? AND s.parent_sid=? AND s.hidden=0 AND s.deleted_at IS NULL
        AND s.writer_gateway_id=m.gateway_id AND s.writer_runtime_id=m.runtime_id
        ${nativeId ? 'AND m.native_session_id=?' : ''}`)
        .all<{ nativeId: string; sid: string; title: string; epoch: number }>(spaceId, sid, ...(nativeId ? [nativeId] : []));
    },
    listKnownSources,
    getSession,
    upsertSessionLink,
    queryProjectsPage,
    querySessionsPage,
    readOrgFieldsForResource,
    mergeOrgField,
    storeVerifiedReplica,
    getSealCheck,
    markSealDirty,
    markSealChecked,
    adoptTurnSeal,
    getVerifiedReplica,
    getCommandReceipt,
    reserveCommandReceipt,
    updateCommandReceipt,
    listPendingReceipts,
    getHandover,
    saveHandover,
  };
}

export type CatalogStore = ReturnType<typeof createCatalogStore>;
