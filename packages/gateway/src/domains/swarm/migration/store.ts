import crypto from 'node:crypto';
import path from 'node:path';
import { openSqliteDb, type SqliteDb } from '../../../core/sqlite.ts';
import type { Identity } from '../contracts.ts';
import {
  ALL_INVENTORY_SCOPES,
  MIGRATION_STEPS,
  type BaselineCutpoint,
  type BaselineMismatch,
  type BaselineMissingPage,
  type ChecklistCategory,
  type ChecklistItemRecord,
  type InventoryScope,
  type InventorySnapshot,
  type InventorySourceFailure,
  type MigrationImportCategory,
  type MigrationImportReport,
  type MigrationMappingRecord,
  type MigrationMappingStatus,
  type MigrationProgressRecord,
  type MigrationStep,
  type MigrationStepStatus,
  type ServiceCutoverState,
  type SwarmCutoverService,
} from './types.ts';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS migration_progress (
  space_id TEXT NOT NULL,
  source_instance TEXT NOT NULL,
  step TEXT NOT NULL,
  status TEXT NOT NULL,
  cursor TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  digest TEXT,
  summary_json TEXT,
  error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, source_instance, step)
);

CREATE TABLE IF NOT EXISTS migration_inventory_scope (
  space_id TEXT NOT NULL,
  source_instance TEXT NOT NULL,
  scope TEXT NOT NULL,
  item_count INTEGER NOT NULL DEFAULT 0,
  items_json TEXT NOT NULL DEFAULT '[]',
  scope_digest TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, source_instance, scope)
);

CREATE TABLE IF NOT EXISTS migration_inventory_meta (
  space_id TEXT NOT NULL,
  source_instance TEXT NOT NULL,
  runtime_version TEXT NOT NULL,
  digest TEXT NOT NULL,
  failed_sources_json TEXT NOT NULL DEFAULT '[]',
  captured_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, source_instance)
);

CREATE TABLE IF NOT EXISTS migration_meta (
  space_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (space_id, key)
);

CREATE TABLE IF NOT EXISTS migration_mapping (
  space_id TEXT NOT NULL,
  source_instance TEXT NOT NULL,
  legacy_hub_id TEXT NOT NULL,
  legacy_host_id TEXT NOT NULL,
  legacy_resource_id TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  status TEXT NOT NULL,
  verified_device_id TEXT,
  verified_gateway_id TEXT,
  verified_runtime_id TEXT,
  target_resource_id TEXT,
  workspace_ref TEXT,
  reason TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, legacy_hub_id, legacy_host_id, legacy_resource_id)
);
CREATE INDEX IF NOT EXISTS idx_migration_mapping_status
  ON migration_mapping(space_id, source_instance, status);

CREATE TABLE IF NOT EXISTS migration_baseline_state (
  space_id TEXT NOT NULL,
  source_instance TEXT NOT NULL,
  cutpoint_json TEXT,
  caught_up_events INTEGER NOT NULL DEFAULT 0,
  pages_verified INTEGER NOT NULL DEFAULT 0,
  items_verified INTEGER NOT NULL DEFAULT 0,
  next_cursor TEXT,
  complete INTEGER NOT NULL DEFAULT 0,
  missing_pages_json TEXT NOT NULL DEFAULT '[]',
  incomplete_partitions_json TEXT NOT NULL DEFAULT '[]',
  mismatches_json TEXT NOT NULL DEFAULT '[]',
  generation INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, source_instance)
);

CREATE TABLE IF NOT EXISTS migration_checklist (
  space_id TEXT NOT NULL,
  source_instance TEXT NOT NULL,
  item_id TEXT NOT NULL,
  category TEXT NOT NULL,
  selected INTEGER NOT NULL DEFAULT 0,
  excluded INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  bytes_copied INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, source_instance, category, item_id)
);

CREATE TABLE IF NOT EXISTS migration_import_op (
  space_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  category TEXT NOT NULL,
  source_id TEXT NOT NULL,
  watermark_json TEXT,
  status TEXT NOT NULL,
  report_json TEXT,
  error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, operation_id)
);

CREATE TABLE IF NOT EXISTS migration_forgotten_barrier (
  space_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, source_id, entity_id)
);

CREATE TABLE IF NOT EXISTS migration_cutover (
  space_id TEXT NOT NULL,
  service TEXT NOT NULL,
  read_path TEXT NOT NULL DEFAULT 'legacy',
  write_path TEXT NOT NULL DEFAULT 'legacy',
  confirmed_generation INTEGER NOT NULL DEFAULT 0,
  entry_mode TEXT NOT NULL DEFAULT 'unknown',
  frozen_at INTEGER,
  activated_at INTEGER,
  owner_device_id TEXT,
  owner_instance_id TEXT,
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, service)
);

CREATE TABLE IF NOT EXISTS migration_retired_auth (
  space_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  legacy_id TEXT NOT NULL,
  label TEXT,
  reason TEXT NOT NULL,
  revoked_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, kind, legacy_id)
);
`;

export function deriveMigrationSpaceId(identity: Identity): string {
  return `${identity.issuerId}:${identity.accountId}:${identity.networkId}:${identity.appId}`;
}

export function computeDigest(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export class MigrationStore {
  private readonly db: SqliteDb;
  private readonly ownsDb: boolean;
  private closed = false;

  private constructor(db: SqliteDb, ownsDb: boolean) {
    this.db = db;
    this.ownsDb = ownsDb;
  }

  static async open(dataDir: string, existingDb?: SqliteDb): Promise<MigrationStore> {
    const db =
      existingDb ??
      (await openSqliteDb(path.join(dataDir, 'swarm-migration.sqlite'), {
        wal: true,
        foreignKeys: true,
        busyTimeoutMs: 5000,
      }));
    db.exec(SCHEMA_SQL);
    return new MigrationStore(db, !existingDb);
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new Error('MigrationStore is closed');
    }
  }

  getProgress(spaceId: string, sourceInstance: string, step: MigrationStep): MigrationProgressRecord {
    this.ensureOpen();
    const row = this.db
      .prepare(
        `SELECT status, cursor, generation, digest, summary_json, error, updated_at
         FROM migration_progress
         WHERE space_id = ? AND source_instance = ? AND step = ?`,
      )
      .get<{
        status: MigrationStepStatus;
        cursor: string | null;
        generation: number;
        digest: string | null;
        summary_json: string | null;
        error: string | null;
        updated_at: number;
      }>(spaceId, sourceInstance, step);

    if (!row) {
      return {
        spaceId,
        sourceInstance,
        step,
        status: 'not_started',
        cursor: null,
        generation: 0,
        updatedAt: 0,
      };
    }

    return {
      spaceId,
      sourceInstance,
      step,
      status: row.status,
      cursor: row.cursor,
      generation: row.generation,
      ...(row.digest ? { digest: row.digest } : {}),
      ...(row.summary_json ? { summary: JSON.parse(row.summary_json) as Record<string, unknown> } : {}),
      ...(row.error ? { error: row.error } : {}),
      updatedAt: row.updated_at,
    };
  }

  getAllProgress(spaceId: string, sourceInstance: string): Record<MigrationStep, MigrationProgressRecord> {
    this.ensureOpen();
    const out = {} as Record<MigrationStep, MigrationProgressRecord>;
    for (const step of MIGRATION_STEPS) {
      out[step] = this.getProgress(spaceId, sourceInstance, step);
    }
    return out;
  }

  saveProgress(record: MigrationProgressRecord): void {
    this.ensureOpen();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO migration_progress (
             space_id, source_instance, step, status, cursor, generation, digest, summary_json, error, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(space_id, source_instance, step) DO UPDATE SET
             status = excluded.status,
             cursor = excluded.cursor,
             generation = excluded.generation,
             digest = excluded.digest,
             summary_json = excluded.summary_json,
             error = excluded.error,
             updated_at = excluded.updated_at`,
        )
        .run(
          record.spaceId,
          record.sourceInstance,
          record.step,
          record.status,
          record.cursor,
          record.generation,
          record.digest ?? null,
          record.summary ? JSON.stringify(record.summary) : null,
          record.error ?? null,
          record.updatedAt,
        );
    });
  }

  saveInventoryScope(input: {
    readonly spaceId: string;
    readonly sourceInstance: string;
    readonly scope: InventoryScope;
    readonly items: readonly unknown[];
    readonly scopeDigest: string;
    readonly updatedAt: number;
  }): void {
    this.ensureOpen();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO migration_inventory_scope (
             space_id, source_instance, scope, item_count, items_json, scope_digest, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(space_id, source_instance, scope) DO UPDATE SET
             item_count = excluded.item_count,
             items_json = excluded.items_json,
             scope_digest = excluded.scope_digest,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.spaceId,
          input.sourceInstance,
          input.scope,
          input.items.length,
          JSON.stringify(input.items),
          input.scopeDigest,
          input.updatedAt,
        );
    });
  }

  loadInventoryScopeCounts(spaceId: string, sourceInstance: string): {
    readonly counts: Record<InventoryScope, number>;
    readonly digests: Record<string, string>;
  } {
    this.ensureOpen();
    const counts = {} as Record<InventoryScope, number>;
    for (const s of ALL_INVENTORY_SCOPES) {
      counts[s] = 0;
    }
    const digests: Record<string, string> = {};
    const rows = this.db
      .prepare(
        `SELECT scope, item_count, scope_digest
         FROM migration_inventory_scope
         WHERE space_id = ? AND source_instance = ?`,
      )
      .all<{ scope: InventoryScope; item_count: number; scope_digest: string }>(spaceId, sourceInstance);

    for (const row of rows) {
      counts[row.scope] = row.item_count;
      digests[row.scope] = row.scope_digest;
    }
    return { counts, digests };
  }

  loadInventoryScopeItems<T = unknown>(
    spaceId: string,
    sourceInstance: string,
    scope: InventoryScope,
  ): readonly T[] {
    this.ensureOpen();
    const row = this.db
      .prepare(
        `SELECT items_json FROM migration_inventory_scope
         WHERE space_id = ? AND source_instance = ? AND scope = ?`,
      )
      .get<{ items_json: string }>(spaceId, sourceInstance, scope);
    if (!row) return [];
    try {
      const parsed = JSON.parse(row.items_json);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }

  saveInventoryMeta(input: {
    readonly spaceId: string;
    readonly sourceInstance: string;
    readonly runtimeVersion: string;
    readonly digest: string;
    readonly failedSources: readonly InventorySourceFailure[];
    readonly capturedAt: number;
  }): void {
    this.ensureOpen();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO migration_inventory_meta (
             space_id, source_instance, runtime_version, digest, failed_sources_json, captured_at
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(space_id, source_instance) DO UPDATE SET
             runtime_version = excluded.runtime_version,
             digest = excluded.digest,
             failed_sources_json = excluded.failed_sources_json,
             captured_at = excluded.captured_at`,
        )
        .run(
          input.spaceId,
          input.sourceInstance,
          input.runtimeVersion,
          input.digest,
          JSON.stringify(input.failedSources),
          input.capturedAt,
        );
    });
  }

  loadInventorySnapshot(spaceId: string, sourceInstance: string): InventorySnapshot | null {
    this.ensureOpen();
    const meta = this.db
      .prepare(
        `SELECT runtime_version, digest, failed_sources_json, captured_at
         FROM migration_inventory_meta
         WHERE space_id = ? AND source_instance = ?`,
      )
      .get<{
        runtime_version: string;
        digest: string;
        failed_sources_json: string;
        captured_at: number;
      }>(spaceId, sourceInstance);

    if (!meta) return null;
    const { counts } = this.loadInventoryScopeCounts(spaceId, sourceInstance);
    const failedSources = JSON.parse(meta.failed_sources_json) as InventorySourceFailure[];
    return {
      spaceId,
      sourceInstance,
      runtimeVersion: meta.runtime_version,
      digest: meta.digest,
      countsByScope: counts,
      failedSources,
      complete: failedSources.length === 0,
      capturedAt: meta.captured_at,
    };
  }

  upsertMapping(record: MigrationMappingRecord): void {
    this.ensureOpen();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO migration_mapping (
             space_id, source_instance, legacy_hub_id, legacy_host_id, legacy_resource_id,
             resource_kind, status, verified_device_id, verified_gateway_id, verified_runtime_id,
             target_resource_id, workspace_ref, reason, generation, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(space_id, legacy_hub_id, legacy_host_id, legacy_resource_id) DO UPDATE SET
             source_instance = excluded.source_instance,
             resource_kind = excluded.resource_kind,
             status = excluded.status,
             verified_device_id = excluded.verified_device_id,
             verified_gateway_id = excluded.verified_gateway_id,
             verified_runtime_id = excluded.verified_runtime_id,
             target_resource_id = excluded.target_resource_id,
             workspace_ref = excluded.workspace_ref,
             reason = excluded.reason,
             generation = excluded.generation,
             updated_at = excluded.updated_at`,
        )
        .run(
          record.spaceId,
          record.sourceInstance,
          record.legacyHubId,
          record.legacyHostId,
          record.legacyResourceId,
          record.resourceKind,
          record.status,
          record.verifiedDeviceId ?? null,
          record.verifiedGatewayId ?? null,
          record.verifiedRuntimeId ?? null,
          record.targetResourceId ?? null,
          record.workspaceRef ?? null,
          record.reason ?? null,
          record.generation,
          record.updatedAt,
        );
    });
  }

  listMappings(
    spaceId: string,
    filter?: { readonly status?: MigrationMappingStatus; readonly sourceInstance?: string },
  ): readonly MigrationMappingRecord[] {
    this.ensureOpen();
    const conditions = ['space_id = ?'];
    const params: unknown[] = [spaceId];
    if (filter?.sourceInstance) {
      conditions.push('source_instance = ?');
      params.push(filter.sourceInstance);
    }
    if (filter?.status) {
      conditions.push('status = ?');
      params.push(filter.status);
    }
    const rows = this.db
      .prepare(
        `SELECT space_id, source_instance, legacy_hub_id, legacy_host_id, legacy_resource_id,
                resource_kind, status, verified_device_id, verified_gateway_id, verified_runtime_id,
                target_resource_id, workspace_ref, reason, generation, updated_at
         FROM migration_mapping
         WHERE ${conditions.join(' AND ')}
         ORDER BY resource_kind ASC, legacy_hub_id ASC, legacy_host_id ASC, legacy_resource_id ASC`,
      )
      .all<{
        space_id: string;
        source_instance: string;
        legacy_hub_id: string;
        legacy_host_id: string;
        legacy_resource_id: string;
        resource_kind: 'project' | 'session';
        status: MigrationMappingStatus;
        verified_device_id: string | null;
        verified_gateway_id: string | null;
        verified_runtime_id: string | null;
        target_resource_id: string | null;
        workspace_ref: string | null;
        reason: string | null;
        generation: number;
        updated_at: number;
      }>(...params);

    return rows.map((row) => ({
      spaceId: row.space_id,
      sourceInstance: row.source_instance,
      legacyHubId: row.legacy_hub_id,
      legacyHostId: row.legacy_host_id,
      legacyResourceId: row.legacy_resource_id,
      resourceKind: row.resource_kind,
      status: row.status,
      ...(row.verified_device_id ? { verifiedDeviceId: row.verified_device_id } : {}),
      ...(row.verified_gateway_id ? { verifiedGatewayId: row.verified_gateway_id } : {}),
      ...(row.verified_runtime_id ? { verifiedRuntimeId: row.verified_runtime_id } : {}),
      ...(row.target_resource_id ? { targetResourceId: row.target_resource_id } : {}),
      ...(row.workspace_ref ? { workspaceRef: row.workspace_ref } : {}),
      inheritedGrants: false as const,
      ...(row.reason ? { reason: row.reason } : {}),
      generation: row.generation,
      updatedAt: row.updated_at,
    }));
  }

  loadBaselineState(spaceId: string, sourceInstance: string): {
    readonly cutpoint: BaselineCutpoint | null;
    readonly caughtUpEvents: number;
    readonly pagesVerified: number;
    readonly itemsVerified: number;
    readonly nextCursor: string | null;
    readonly complete: boolean;
    readonly missingPages: readonly BaselineMissingPage[];
    readonly incompletePartitions: readonly string[];
    readonly mismatches: readonly BaselineMismatch[];
    readonly generation: number;
    readonly updatedAt: number;
  } | null {
    this.ensureOpen();
    const row = this.db
      .prepare(
        `SELECT cutpoint_json, caught_up_events, pages_verified, items_verified, next_cursor,
                complete, missing_pages_json, incomplete_partitions_json, mismatches_json, generation, updated_at
         FROM migration_baseline_state
         WHERE space_id = ? AND source_instance = ?`,
      )
      .get<{
        cutpoint_json: string | null;
        caught_up_events: number;
        pages_verified: number;
        items_verified: number;
        next_cursor: string | null;
        complete: number;
        missing_pages_json: string;
        incomplete_partitions_json: string;
        mismatches_json: string;
        generation: number;
        updated_at: number;
      }>(spaceId, sourceInstance);
    if (!row) return null;
    return {
      cutpoint: row.cutpoint_json ? (JSON.parse(row.cutpoint_json) as BaselineCutpoint) : null,
      caughtUpEvents: row.caught_up_events,
      pagesVerified: row.pages_verified,
      itemsVerified: row.items_verified,
      nextCursor: row.next_cursor,
      complete: row.complete === 1,
      missingPages: JSON.parse(row.missing_pages_json) as BaselineMissingPage[],
      incompletePartitions: JSON.parse(row.incomplete_partitions_json) as string[],
      mismatches: JSON.parse(row.mismatches_json) as BaselineMismatch[],
      generation: row.generation,
      updatedAt: row.updated_at,
    };
  }

  saveBaselineState(input: {
    readonly spaceId: string;
    readonly sourceInstance: string;
    readonly cutpoint: BaselineCutpoint | null;
    readonly caughtUpEvents: number;
    readonly pagesVerified: number;
    readonly itemsVerified: number;
    readonly nextCursor: string | null;
    readonly complete: boolean;
    readonly missingPages: readonly BaselineMissingPage[];
    readonly incompletePartitions: readonly string[];
    readonly mismatches: readonly BaselineMismatch[];
    readonly generation: number;
    readonly updatedAt: number;
  }): void {
    this.ensureOpen();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO migration_baseline_state (
             space_id, source_instance, cutpoint_json, caught_up_events, pages_verified, items_verified,
             next_cursor, complete, missing_pages_json, incomplete_partitions_json, mismatches_json,
             generation, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(space_id, source_instance) DO UPDATE SET
             cutpoint_json = excluded.cutpoint_json,
             caught_up_events = excluded.caught_up_events,
             pages_verified = excluded.pages_verified,
             items_verified = excluded.items_verified,
             next_cursor = excluded.next_cursor,
             complete = excluded.complete,
             missing_pages_json = excluded.missing_pages_json,
             incomplete_partitions_json = excluded.incomplete_partitions_json,
             mismatches_json = excluded.mismatches_json,
             generation = excluded.generation,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.spaceId,
          input.sourceInstance,
          input.cutpoint ? JSON.stringify(input.cutpoint) : null,
          input.caughtUpEvents,
          input.pagesVerified,
          input.itemsVerified,
          input.nextCursor,
          input.complete ? 1 : 0,
          JSON.stringify(input.missingPages),
          JSON.stringify(input.incompletePartitions),
          JSON.stringify(input.mismatches),
          input.generation,
          input.updatedAt,
        );
    });
  }

  upsertChecklistItem(item: ChecklistItemRecord): void {
    this.ensureOpen();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO migration_checklist (
             space_id, source_instance, item_id, category, selected, excluded, reason, status, bytes_copied, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(space_id, source_instance, category, item_id) DO UPDATE SET
             selected = excluded.selected,
             excluded = excluded.excluded,
             reason = excluded.reason,
             status = excluded.status,
             bytes_copied = excluded.bytes_copied,
             updated_at = excluded.updated_at`,
        )
        .run(
          item.spaceId,
          item.sourceInstance,
          item.itemId,
          item.category,
          item.selected ? 1 : 0,
          item.excluded ? 1 : 0,
          item.reason ?? null,
          item.status,
          item.bytesCopied ?? null,
          item.updatedAt,
        );
    });
  }

  listChecklist(spaceId: string, sourceInstance: string): readonly ChecklistItemRecord[] {
    this.ensureOpen();
    const rows = this.db
      .prepare(
        `SELECT space_id, source_instance, item_id, category, selected, excluded, reason, status, bytes_copied, updated_at
         FROM migration_checklist
         WHERE space_id = ? AND source_instance = ?
         ORDER BY category ASC, item_id ASC`,
      )
      .all<{
        space_id: string;
        source_instance: string;
        item_id: string;
        category: ChecklistCategory;
        selected: number;
        excluded: number;
        reason: string | null;
        status: ChecklistItemRecord['status'];
        bytes_copied: number | null;
        updated_at: number;
      }>(spaceId, sourceInstance);

    return rows.map((row) => ({
      spaceId: row.space_id,
      sourceInstance: row.source_instance,
      itemId: row.item_id,
      category: row.category,
      selected: row.selected === 1,
      excluded: row.excluded === 1,
      ...(row.reason ? { reason: row.reason } : {}),
      status: row.status,
      ...(row.bytes_copied !== null ? { bytesCopied: row.bytes_copied } : {}),
      updatedAt: row.updated_at,
    }));
  }

  getImportOp(spaceId: string, operationId: string): {
    readonly operationId: string;
    readonly category: MigrationImportCategory;
    readonly sourceId: string;
    readonly watermark?: Record<string, unknown>;
    readonly status: 'running' | 'completed' | 'cancelled' | 'failed';
    readonly report?: MigrationImportReport;
    readonly error?: string;
    readonly updatedAt: number;
  } | null {
    this.ensureOpen();
    const row = this.db
      .prepare(
        `SELECT operation_id, category, source_id, watermark_json, status, report_json, error, updated_at
         FROM migration_import_op
         WHERE space_id = ? AND operation_id = ?`,
      )
      .get<{
        operation_id: string;
        category: MigrationImportCategory;
        source_id: string;
        watermark_json: string | null;
        status: 'running' | 'completed' | 'cancelled' | 'failed';
        report_json: string | null;
        error: string | null;
        updated_at: number;
      }>(spaceId, operationId);
    if (!row) return null;
    return {
      operationId: row.operation_id,
      category: row.category,
      sourceId: row.source_id,
      ...(row.watermark_json ? { watermark: JSON.parse(row.watermark_json) as Record<string, unknown> } : {}),
      status: row.status,
      ...(row.report_json ? { report: JSON.parse(row.report_json) as MigrationImportReport } : {}),
      ...(row.error ? { error: row.error } : {}),
      updatedAt: row.updated_at,
    };
  }

  saveImportOp(input: {
    readonly spaceId: string;
    readonly operationId: string;
    readonly category: MigrationImportCategory;
    readonly sourceId: string;
    readonly watermark?: Record<string, unknown>;
    readonly status: 'running' | 'completed' | 'cancelled' | 'failed';
    readonly report?: MigrationImportReport;
    readonly error?: string;
    readonly updatedAt: number;
  }): void {
    this.ensureOpen();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO migration_import_op (
             space_id, operation_id, category, source_id, watermark_json, status, report_json, error, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(space_id, operation_id) DO UPDATE SET
             category = excluded.category,
             source_id = excluded.source_id,
             watermark_json = excluded.watermark_json,
             status = excluded.status,
             report_json = excluded.report_json,
             error = excluded.error,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.spaceId,
          input.operationId,
          input.category,
          input.sourceId,
          input.watermark ? JSON.stringify(input.watermark) : null,
          input.status,
          input.report ? JSON.stringify(input.report) : null,
          input.error ?? null,
          input.updatedAt,
        );
    });
  }

  recordForgottenBarriers(
    spaceId: string,
    sourceId: string,
    entityIds: readonly string[],
    recordedAt: number,
  ): void {
    this.ensureOpen();
    if (entityIds.length === 0) return;
    this.db.transaction(() => {
      const stmt = this.db.prepare(
        `INSERT INTO migration_forgotten_barrier (space_id, source_id, entity_id, recorded_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(space_id, source_id, entity_id) DO NOTHING`,
      );
      for (const id of entityIds) {
        const trimmed = id.trim();
        if (trimmed) stmt.run(spaceId, sourceId, trimmed, recordedAt);
      }
    });
  }

  listForgottenBarriers(spaceId: string, sourceId?: string): ReadonlySet<string> {
    this.ensureOpen();
    const rows = sourceId
      ? this.db
          .prepare('SELECT entity_id FROM migration_forgotten_barrier WHERE space_id = ? AND source_id = ?')
          .all<{ entity_id: string }>(spaceId, sourceId)
      : this.db
          .prepare('SELECT entity_id FROM migration_forgotten_barrier WHERE space_id = ?')
          .all<{ entity_id: string }>(spaceId);
    return new Set(rows.map((r) => r.entity_id));
  }

  getGlobalGeneration(spaceId: string): number {
    this.ensureOpen();
    const row = this.db
      .prepare('SELECT value FROM migration_meta WHERE space_id = ? AND key = ?')
      .get<{ value: string }>(spaceId, 'generation');
    if (!row) return 0;
    const parsed = Number(row.value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }

  setGlobalGeneration(spaceId: string, generation: number): void {
    this.ensureOpen();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO migration_meta (space_id, key, value)
           VALUES (?, 'generation', ?)
           ON CONFLICT(space_id, key) DO UPDATE SET value = excluded.value`,
        )
        .run(spaceId, String(generation));
    });
  }

  getCutoverState(spaceId: string, service: SwarmCutoverService): ServiceCutoverState {
    this.ensureOpen();
    const row = this.db
      .prepare(
        `SELECT space_id, service, read_path, write_path, confirmed_generation, entry_mode,
                frozen_at, activated_at, owner_device_id, owner_instance_id, last_error, updated_at
         FROM migration_cutover
         WHERE space_id = ? AND service = ?`,
      )
      .get<{
        space_id: string;
        service: SwarmCutoverService;
        read_path: 'legacy' | 'swarm';
        write_path: 'legacy' | 'frozen' | 'swarm';
        confirmed_generation: number;
        entry_mode: ServiceCutoverState['entryMode'];
        frozen_at: number | null;
        activated_at: number | null;
        owner_device_id: string | null;
        owner_instance_id: string | null;
        last_error: string | null;
        updated_at: number;
      }>(spaceId, service);
    if (!row) {
      return {
        spaceId,
        service,
        readPath: 'legacy',
        writePath: 'legacy',
        confirmedGeneration: 0,
        entryMode: 'unknown',
        updatedAt: 0,
      };
    }
    return {
      spaceId: row.space_id,
      service: row.service,
      readPath: row.read_path,
      writePath: row.write_path,
      confirmedGeneration: row.confirmed_generation,
      entryMode: row.entry_mode,
      ...(row.frozen_at !== null ? { frozenAt: row.frozen_at } : {}),
      ...(row.activated_at !== null ? { activatedAt: row.activated_at } : {}),
      ...(row.owner_device_id ? { ownerDeviceId: row.owner_device_id } : {}),
      ...(row.owner_instance_id ? { ownerInstanceId: row.owner_instance_id } : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      updatedAt: row.updated_at,
    };
  }

  listCutoverStates(spaceId: string): readonly ServiceCutoverState[] {
    this.ensureOpen();
    const rows = this.db
      .prepare(
        `SELECT space_id, service, read_path, write_path, confirmed_generation, entry_mode,
                frozen_at, activated_at, owner_device_id, owner_instance_id, last_error, updated_at
         FROM migration_cutover
         WHERE space_id = ?
         ORDER BY service ASC`,
      )
      .all<{
        space_id: string;
        service: SwarmCutoverService;
        read_path: 'legacy' | 'swarm';
        write_path: 'legacy' | 'frozen' | 'swarm';
        confirmed_generation: number;
        entry_mode: ServiceCutoverState['entryMode'];
        frozen_at: number | null;
        activated_at: number | null;
        owner_device_id: string | null;
        owner_instance_id: string | null;
        last_error: string | null;
        updated_at: number;
      }>(spaceId);
    return rows.map((row) => ({
      spaceId: row.space_id,
      service: row.service,
      readPath: row.read_path,
      writePath: row.write_path,
      confirmedGeneration: row.confirmed_generation,
      entryMode: row.entry_mode,
      ...(row.frozen_at !== null ? { frozenAt: row.frozen_at } : {}),
      ...(row.activated_at !== null ? { activatedAt: row.activated_at } : {}),
      ...(row.owner_device_id ? { ownerDeviceId: row.owner_device_id } : {}),
      ...(row.owner_instance_id ? { ownerInstanceId: row.owner_instance_id } : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      updatedAt: row.updated_at,
    }));
  }

  saveCutoverState(state: ServiceCutoverState): void {
    this.ensureOpen();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO migration_cutover (
             space_id, service, read_path, write_path, confirmed_generation, entry_mode,
             frozen_at, activated_at, owner_device_id, owner_instance_id, last_error, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(space_id, service) DO UPDATE SET
             read_path = excluded.read_path,
             write_path = excluded.write_path,
             confirmed_generation = excluded.confirmed_generation,
             entry_mode = excluded.entry_mode,
             frozen_at = excluded.frozen_at,
             activated_at = excluded.activated_at,
             owner_device_id = excluded.owner_device_id,
             owner_instance_id = excluded.owner_instance_id,
             last_error = excluded.last_error,
             updated_at = excluded.updated_at`,
        )
        .run(
          state.spaceId,
          state.service,
          state.readPath,
          state.writePath,
          state.confirmedGeneration,
          state.entryMode,
          state.frozenAt ?? null,
          state.activatedAt ?? null,
          state.ownerDeviceId ?? null,
          state.ownerInstanceId ?? null,
          state.lastError ?? null,
          state.updatedAt,
        );
    });
  }

  recordRetiredAuth(input: {
    readonly spaceId: string;
    readonly kind: 'pairing' | 'client' | 'relay' | 'manual_host';
    readonly legacyId: string;
    readonly label?: string;
    readonly reason: string;
    readonly revokedAt: number;
  }): void {
    this.ensureOpen();
    if (!input.legacyId.trim()) return;
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO migration_retired_auth (space_id, kind, legacy_id, label, reason, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(space_id, kind, legacy_id) DO UPDATE SET
             label = COALESCE(excluded.label, migration_retired_auth.label),
             reason = excluded.reason`,
        )
        .run(
          input.spaceId,
          input.kind,
          input.legacyId.trim(),
          input.label ?? null,
          input.reason,
          input.revokedAt,
        );
    });
  }

  isLegacyAuthRevoked(spaceId: string, legacyId: string): boolean {
    this.ensureOpen();
    const trimmed = legacyId.trim();
    if (!trimmed) return false;
    const row = this.db
      .prepare('SELECT 1 AS found FROM migration_retired_auth WHERE space_id = ? AND legacy_id = ? LIMIT 1')
      .get<{ found: number }>(spaceId, trimmed);
    return Boolean(row);
  }

  countRetiredAuth(spaceId: string): number {
    this.ensureOpen();
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM migration_retired_auth WHERE space_id = ?')
      .get<{ cnt: number }>(spaceId);
    return row?.cnt ?? 0;
  }

  listRetiredAuth(spaceId: string): readonly {
    readonly kind: string;
    readonly legacyId: string;
    readonly label?: string;
    readonly reason: string;
    readonly revokedAt: number;
  }[] {
    this.ensureOpen();
    const rows = this.db
      .prepare(
        `SELECT kind, legacy_id, label, reason, revoked_at
         FROM migration_retired_auth
         WHERE space_id = ?
         ORDER BY revoked_at DESC`,
      )
      .all<{ kind: string; legacy_id: string; label: string | null; reason: string; revoked_at: number }>(spaceId);
    return rows.map((row) => ({
      kind: row.kind,
      legacyId: row.legacy_id,
      ...(row.label ? { label: row.label } : {}),
      reason: row.reason,
      revokedAt: row.revoked_at,
    }));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsDb) {
      this.db.close();
    }
  }
}
