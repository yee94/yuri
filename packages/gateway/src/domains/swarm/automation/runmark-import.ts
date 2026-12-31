import crypto from 'node:crypto';
import type {
  Caller,
  MatterRecord,
  MemoryRecord,
  NativeSourceDataPort,
  RunmarkImportConflict,
  RunmarkImportItem,
  RunmarkImportPayload,
  RunmarkImportReport,
  SummaryRecord,
} from './contracts.ts';
import type { AutomationStore } from './store.ts';

export interface RunmarkImportHelpers {
  readonly now: () => number;
  readonly sourceData?: NativeSourceDataPort;
  readonly enqueueMemorySync: (store: AutomationStore, rec: MemoryRecord, now: number) => void;
  readonly enqueueMatterSync: (store: AutomationStore, rec: MatterRecord, now: number) => void;
  readonly enqueueSummarySync: (store: AutomationStore, rec: SummaryRecord, now: number) => void;
  readonly canAccessProject: (caller: Caller, projectId: string, op: 'mutate') => boolean;
  readonly canAccessAgent: (caller: Caller, scope: string, agentKey: string | undefined, op: 'mutate') => boolean;
}

function recordConflict(
  store: AutomationStore,
  sourceSystem: string,
  item: RunmarkImportItem,
  reason: string,
  existingId: string | undefined,
  now: number,
): RunmarkImportConflict {
  // Never copy toolHistory into conflict payloads either; deterministic ID makes re-import idempotent
  const { toolHistory: _dropped, ...sanitized } = item;
  const conflict: RunmarkImportConflict = {
    conflictId: `rmc:${sourceSystem}:${item.sourceRecordId}:${reason}`,
    sourceSystem,
    sourceRecordId: item.sourceRecordId,
    entityType: item.entityType,
    reason,
    ...(existingId ? { existingId } : {}),
    candidateJson: JSON.stringify(sanitized),
    createdAt: now,
  };
  store.insertRunmarkConflict(conflict);
  return conflict;
}

export async function runRunmarkImport(
  store: AutomationStore,
  caller: Caller,
  payload: RunmarkImportPayload,
  helpers: RunmarkImportHelpers,
): Promise<RunmarkImportReport> {
  const now = helpers.now();
  let imported = 0;
  let skippedDuplicates = 0;
  let skippedForgotten = 0;
  const conflicts: RunmarkImportConflict[] = [];

  // Pre-verify referenced projects asynchronously before transactional writes
  const projectValidity = new Map<string, boolean>();
  if (helpers.sourceData?.verifyProjectExists) {
    const projectIds = new Set<string>();
    for (const item of payload.items) {
      if (item.projectId && item.projectId !== 'account') projectIds.add(item.projectId);
      if (item.scope && item.scope !== 'account') projectIds.add(item.scope);
    }
    for (const pid of projectIds) {
      projectValidity.set(pid, await helpers.sourceData.verifyProjectExists(pid));
    }
  }

  store.transaction(() => {
    for (const item of payload.items) {
      // 1. Idempotency check by (sourceSystem, sourceRecordId)
      const mapped = store.getRunmarkImportMap(payload.sourceSystem, item.sourceRecordId);
      if (mapped) {
        skippedDuplicates += 1;
        continue;
      }

      const targetId = item.targetId ?? `rm_${payload.sourceSystem}_${item.sourceRecordId}`;
      const projectOrScope =
        item.entityType === 'memory'
          ? (item.scope ?? item.projectId ?? 'account')
          : (item.projectId ?? 'default');

      // 2. Verify project existence when verifier is injected
      if (projectOrScope !== 'account' && projectValidity.has(projectOrScope) && !projectValidity.get(projectOrScope)) {
        conflicts.push(recordConflict(store, payload.sourceSystem, item, 'project_not_found', undefined, now));
        continue;
      }

      // 3. Verify project & agent permissions
      if (
        !helpers.canAccessProject(caller, projectOrScope, 'mutate') ||
        !helpers.canAccessAgent(caller, projectOrScope, item.agentKey, 'mutate')
      ) {
        conflicts.push(recordConflict(store, payload.sourceSystem, item, 'permission_denied', undefined, now));
        continue;
      }

      if (item.entityType === 'memory') {
        // 4. Verify forgotten records & source barriers so forgotten memories NEVER resurrect
        const existing = store.getMemory(targetId);
        if (existing?.status === 'forgotten' || item.forgotten) {
          skippedForgotten += 1;
          store.upsertRunmarkImportMap({
            sourceSystem: payload.sourceSystem,
            sourceRecordId: item.sourceRecordId,
            targetEntityType: 'memory',
            targetEntityId: targetId,
            status: 'skipped_forgotten',
            watermark: payload.watermark,
            importedAt: now,
          });
          continue;
        }
        const hitBarrier = (item.sources ?? []).some((s) => store.hasForgottenBarrierForSource(s) !== null);
        if (hitBarrier) {
          skippedForgotten += 1;
          store.upsertRunmarkImportMap({
            sourceSystem: payload.sourceSystem,
            sourceRecordId: item.sourceRecordId,
            targetEntityType: 'memory',
            targetEntityId: targetId,
            status: 'skipped_forgotten_barrier',
            watermark: payload.watermark,
            importedAt: now,
          });
          continue;
        }

        // 5. Deduplication check: if an unrelated record already occupies targetId with different body -> conflict
        if (existing) {
          if (existing.body === (item.body ?? '')) {
            skippedDuplicates += 1;
            store.upsertRunmarkImportMap({
              sourceSystem: payload.sourceSystem,
              sourceRecordId: item.sourceRecordId,
              targetEntityType: 'memory',
              targetEntityId: existing.id,
              status: 'deduplicated',
              watermark: payload.watermark,
              importedAt: now,
            });
          } else {
            conflicts.push(
              recordConflict(store, payload.sourceSystem, item, 'dedup_conflict_existing_memory', existing.id, now),
            );
          }
          continue;
        }

        const record: MemoryRecord = {
          id: targetId,
          scope: projectOrScope,
          ...(item.agentKey ? { agentKey: item.agentKey } : {}),
          kind: item.kind ?? 'fact',
          body: item.body ?? '',
          revision: 1,
          sources: item.sources ? [...item.sources] : [],
          conflictBranches: [],
          status: 'active',
          updatedAt: now,
          updatedBy: caller.principal.instanceId,
          lastOrigin: 'import',
        };
        store.upsertMemory(record);
        helpers.enqueueMemorySync(store, record, now);
        store.upsertRunmarkImportMap({
          sourceSystem: payload.sourceSystem,
          sourceRecordId: item.sourceRecordId,
          targetEntityType: 'memory',
          targetEntityId: record.id,
          status: 'imported',
          watermark: payload.watermark,
          importedAt: now,
        });
        imported += 1;
        continue;
      }

      if (item.entityType === 'matter') {
        const existing = store.getMatter(targetId);
        if (existing) {
          if (existing.title === (item.title ?? '') && existing.progress === (item.progress ?? '')) {
            skippedDuplicates += 1;
            store.upsertRunmarkImportMap({
              sourceSystem: payload.sourceSystem,
              sourceRecordId: item.sourceRecordId,
              targetEntityType: 'matter',
              targetEntityId: existing.id,
              status: 'deduplicated',
              watermark: payload.watermark,
              importedAt: now,
            });
          } else {
            conflicts.push(
              recordConflict(store, payload.sourceSystem, item, 'dedup_conflict_existing_matter', existing.id, now),
            );
          }
          continue;
        }

        const record: MatterRecord = {
          id: targetId,
          projectId: projectOrScope,
          title: item.title ?? 'Imported matter',
          progress: item.progress ?? '',
          status: item.status ?? 'open',
          lockedFields: [],
          links: item.links ? [...item.links] : [],
          revision: 1,
          historyRefs: [
            {
              eventId: `hev_${crypto.randomUUID()}`,
              revision: 1,
              at: now,
              actor: caller.principal.instanceId,
              origin: 'import',
              operationId: `import:${payload.sourceSystem}:${item.sourceRecordId}`,
              changedFields: ['title', 'progress', 'status'],
              status: item.status ?? 'open',
            },
          ],
          conflictBranches: [],
          updatedAt: now,
          updatedBy: caller.principal.instanceId,
          lastOrigin: 'import',
        };
        store.upsertMatter(record);
        helpers.enqueueMatterSync(store, record, now);
        store.upsertRunmarkImportMap({
          sourceSystem: payload.sourceSystem,
          sourceRecordId: item.sourceRecordId,
          targetEntityType: 'matter',
          targetEntityId: record.id,
          status: 'imported',
          watermark: payload.watermark,
          importedAt: now,
        });
        imported += 1;
        continue;
      }

      // Summary import
      const existing = store.getSummary(targetId);
      if (existing) {
        skippedDuplicates += 1;
        store.upsertRunmarkImportMap({
          sourceSystem: payload.sourceSystem,
          sourceRecordId: item.sourceRecordId,
          targetEntityType: 'summary',
          targetEntityId: existing.id,
          status: 'deduplicated',
          watermark: payload.watermark,
          importedAt: now,
        });
        continue;
      }

      const record: SummaryRecord = {
        id: targetId,
        sid: item.sid ?? '',
        projectId: projectOrScope,
        range: item.range ?? { from: '', to: '', fromOrder: 0, toOrder: 0 },
        inputRevision: item.inputRevision ?? payload.watermark,
        recipeVersion: item.recipeVersion ?? 'runmark-import',
        conclusions: item.conclusions ? [...item.conclusions] : [],
        remaining: item.remaining ? [...item.remaining] : [],
        evidenceRefs: item.evidenceRefs ? [...item.evidenceRefs] : [],
        status: 'active',
        revision: 1,
        updatedAt: now,
      };
      store.upsertSummary(record);
      helpers.enqueueSummarySync(store, record, now);
      store.upsertRunmarkImportMap({
        sourceSystem: payload.sourceSystem,
        sourceRecordId: item.sourceRecordId,
        targetEntityType: 'summary',
        targetEntityId: record.id,
        status: 'imported',
        watermark: payload.watermark,
        importedAt: now,
      });
      imported += 1;
    }
  });

  return {
    sourceSystem: payload.sourceSystem,
    watermark: payload.watermark,
    imported,
    skippedDuplicates,
    skippedForgotten,
    conflicts,
    toolHistoryCopied: false,
  };
}
