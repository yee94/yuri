import type { Caller, Context } from '../contracts.ts';
import { computeDigest, type MigrationStore } from './store.ts';
import type {
  CancelImportResult,
  KnowledgeImportRequest,
  KnowledgeImportResult,
  MigrationAutomationPort,
  MigrationConfigPort,
  MigrationImportPreview,
  MigrationImportReport,
  MigrationUsagePort,
  RunImportInput,
} from './types.ts';

export function buildImportPreview(input: {
  readonly store: MigrationStore;
  readonly spaceId: string;
  readonly config?: MigrationConfigPort;
  readonly usage?: MigrationUsagePort;
  readonly directory?: string | null;
}): MigrationImportPreview {
  const { store, spaceId, config, usage, directory } = input;
  const configPreview = config ? config.previewNativeImport(directory) : null;
  const usagePendingReconciliation = usage?.listReconciliation ? usage.listReconciliation().length : 0;
  const usageLegacyComplete = usage?.isLegacyMigrationComplete ? usage.isLegacyMigrationComplete() : true;
  const recordedForgottenBarriers = store.listForgottenBarriers(spaceId).size;

  return {
    readonly: true,
    config: configPreview,
    usagePendingReconciliation,
    usageLegacyComplete,
    recordedForgottenBarriers,
  };
}

export async function executeMigrationImport(input: {
  readonly context: Context;
  readonly store: MigrationStore;
  readonly spaceId: string;
  readonly defaultSourceInstance: string;
  readonly config?: MigrationConfigPort;
  readonly usage?: MigrationUsagePort;
  readonly automation?: MigrationAutomationPort;
  readonly importKnowledge?: (request: KnowledgeImportRequest) => Promise<KnowledgeImportResult>;
  readonly activeImports: Map<string, AbortController>;
  readonly request: RunImportInput;
  readonly now: () => number;
}): Promise<MigrationImportReport> {
  const {
    context,
    store,
    spaceId,
    defaultSourceInstance,
    config,
    usage,
    automation,
    importKnowledge,
    activeImports,
    request,
    now,
  } = input;

  const operationId = request.operationId.trim();
  const sourceInstance = request.sourceInstance ?? defaultSourceInstance;
  const sourceId = request.sourceId?.trim() || `${request.category}:${sourceInstance}`;
  const ts = now();

  if (!operationId) {
    return {
      ok: false,
      category: request.category,
      operationId: '',
      sourceId,
      status: 'failed',
      deduplicated: false,
      error: 'operationId is required',
      updatedAt: ts,
    };
  }

  // Persistent operationId idempotency across crashes/restarts
  const existing = store.getImportOp(spaceId, operationId);
  if (existing && existing.status === 'completed' && existing.report) {
    return {
      ...existing.report,
      deduplicated: true,
    };
  }
  if (existing && existing.status === 'cancelled') {
    return {
      ok: false,
      category: existing.category,
      operationId,
      sourceId: existing.sourceId,
      status: 'cancelled',
      deduplicated: true,
      ...(existing.watermark ? { watermark: existing.watermark } : {}),
      updatedAt: existing.updatedAt,
    };
  }

  // Record watermark & forgotten barriers BEFORE importing any effective data!
  const watermark: Record<string, unknown> = {
    ...(request.watermark ?? {}),
    ...(request.cutoverTs !== undefined ? { cutoverTs: request.cutoverTs } : {}),
    sourceId,
    recordedAt: ts,
  };
  if (request.category === 'knowledge' && request.forgottenIds && request.forgottenIds.length > 0) {
    store.recordForgottenBarriers(spaceId, sourceId, request.forgottenIds, ts);
  }

  store.saveImportOp({
    spaceId,
    operationId,
    category: request.category,
    sourceId,
    watermark,
    status: 'running',
    updatedAt: ts,
  });

  const controller = new AbortController();
  activeImports.set(operationId, controller);

  const finalizeStepProgress = (report: MigrationImportReport) => {
    const prevProgress = store.getProgress(spaceId, sourceInstance, 'import');
    store.saveProgress({
      spaceId,
      sourceInstance,
      step: 'import',
      status: report.status === 'completed' ? 'completed' : report.status === 'cancelled' ? 'partial' : 'failed',
      cursor: operationId,
      generation: prevProgress.generation + 1,
      digest: computeDigest({
        category: report.category,
        operationId: report.operationId,
        sourceId: report.sourceId,
        status: report.status,
      }),
      summary: {
        lastCategory: report.category,
        lastOperationId: report.operationId,
        lastStatus: report.status,
        ...(report.importedCount !== undefined ? { importedCount: report.importedCount } : {}),
        ...(report.skippedForgottenCount !== undefined ? { skippedForgottenCount: report.skippedForgottenCount } : {}),
      },
      ...(report.error ? { error: report.error } : {}),
      updatedAt: report.updatedAt,
    });
  };

  try {
    if (request.category === 'config') {
      if (!config) {
        throw new Error('Swarm config feature is not injected');
      }
      const itemIds = request.itemIds ?? [];
      const patchResult = await config.applyNativeImport({
        operationId,
        itemIds,
        ...(request.directory !== undefined ? { directory: request.directory } : {}),
      });
      if (controller.signal.aborted) {
        const cancelled: MigrationImportReport = {
          ok: false,
          category: 'config',
          operationId,
          sourceId,
          status: 'cancelled',
          deduplicated: false,
          watermark,
          updatedAt: now(),
        };
        store.saveImportOp({
          spaceId,
          operationId,
          category: 'config',
          sourceId,
          watermark,
          status: 'cancelled',
          report: cancelled,
          updatedAt: cancelled.updatedAt,
        });
        finalizeStepProgress(cancelled);
        return cancelled;
      }
      const report: MigrationImportReport = {
        ok: patchResult.ok,
        category: 'config',
        operationId,
        sourceId,
        status: patchResult.ok ? 'completed' : 'failed',
        deduplicated: patchResult.deduplicated,
        watermark,
        importedCount: patchResult.ok ? itemIds.length : 0,
        conflictCount: patchResult.conflicts.length,
        ...(patchResult.error ? { error: patchResult.error.message } : {}),
        updatedAt: now(),
      };
      store.saveImportOp({
        spaceId,
        operationId,
        category: 'config',
        sourceId,
        watermark,
        status: report.status,
        report,
        ...(report.error ? { error: report.error } : {}),
        updatedAt: report.updatedAt,
      });
      finalizeStepProgress(report);
      return report;
    }

    if (request.category === 'knowledge') {
      // Load ALL persisted forgotten barriers for this space + source so forgotten items NEVER resurrect!
      const barriers = store.listForgottenBarriers(spaceId, sourceId);
      const rawItems = request.knowledgeItems ?? [];
      const filteredItems = rawItems.filter((item) => !barriers.has(item.id));
      const blockedByBarrier = rawItems.length - filteredItems.length;

      let importedCount = 0;
      let skippedForgottenCount = blockedByBarrier;
      let conflictCount = 0;

      if (importKnowledge) {
        const res = await importKnowledge({
          operationId,
          sourceId,
          watermark,
          forgottenIds: [...barriers],
          items: filteredItems,
          payload: request.knowledgePayload,
          signal: controller.signal,
        });
        importedCount = res.importedCount;
        skippedForgottenCount += res.skippedForgottenCount;
        conflictCount = res.conflictCount;
      } else if (automation) {
        const owner: Caller = { principal: context.network.self, signal: controller.signal };
        const res = await automation.handle(
          new Request('http://yuri.internal/api/yuri/swarm/automation/import/runmark', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              ...(request.knowledgePayload ?? {}),
              operationId,
              sourceId,
              watermark,
              forgottenIds: [...barriers],
              items: filteredItems,
            }),
            signal: controller.signal,
          }),
          owner,
        );
        if (!res.ok) {
          throw new Error(`Automation knowledge import failed (${res.status})`);
        }
        const json = (await res.json().catch(() => ({}))) as {
          importedCount?: number;
          skippedForgottenCount?: number;
          conflictCount?: number;
        };
        importedCount = json.importedCount ?? filteredItems.length;
        skippedForgottenCount += json.skippedForgottenCount ?? 0;
        conflictCount = json.conflictCount ?? 0;
      } else {
        throw new Error('No knowledge importer or automation feature configured');
      }

      if (controller.signal.aborted) {
        const cancelled: MigrationImportReport = {
          ok: false,
          category: 'knowledge',
          operationId,
          sourceId,
          status: 'cancelled',
          deduplicated: false,
          watermark,
          skippedForgottenCount,
          updatedAt: now(),
        };
        store.saveImportOp({
          spaceId,
          operationId,
          category: 'knowledge',
          sourceId,
          watermark,
          status: 'cancelled',
          report: cancelled,
          updatedAt: cancelled.updatedAt,
        });
        finalizeStepProgress(cancelled);
        return cancelled;
      }

      const report: MigrationImportReport = {
        ok: true,
        category: 'knowledge',
        operationId,
        sourceId,
        status: 'completed',
        deduplicated: false,
        watermark,
        importedCount,
        skippedForgottenCount,
        conflictCount,
        updatedAt: now(),
      };
      store.saveImportOp({
        spaceId,
        operationId,
        category: 'knowledge',
        sourceId,
        watermark,
        status: 'completed',
        report,
        updatedAt: report.updatedAt,
      });
      finalizeStepProgress(report);
      return report;
    }

    // Usage historical ledger import (reusing YU usage feature!)
    if (!usage) {
      throw new Error('Swarm usage feature is not injected');
    }
    const usageReport = request.usageRecords
      ? await usage.migrateLegacyRecords(sourceId, request.usageRecords, {
          ...(request.cutoverTs !== undefined ? { cutoverTs: request.cutoverTs } : {}),
        })
      : await usage.migrateLegacyOpenCode({
          ...(request.usageOpenCodeOptions ?? {}),
          ...(request.sourceId ? { sourceId } : {}),
          ...(request.cutoverTs !== undefined ? { cutoverTs: request.cutoverTs } : {}),
        });

    if (controller.signal.aborted) {
      const cancelled: MigrationImportReport = {
        ok: false,
        category: 'usage',
        operationId,
        sourceId,
        status: 'cancelled',
        deduplicated: false,
        watermark,
        updatedAt: now(),
      };
      store.saveImportOp({
        spaceId,
        operationId,
        category: 'usage',
        sourceId,
        watermark,
        status: 'cancelled',
        report: cancelled,
        updatedAt: cancelled.updatedAt,
      });
      finalizeStepProgress(cancelled);
      return cancelled;
    }

    const ok = usageReport.status === 'completed' || usageReport.status === 'no_sources';
    const report: MigrationImportReport = {
      ok,
      category: 'usage',
      operationId,
      sourceId,
      status: ok ? 'completed' : 'failed',
      deduplicated: false,
      watermark: { ...watermark, cutoverTs: usageReport.cutoverTs },
      importedCount: usageReport.importedCount,
      conflictCount: usageReport.conflictCount,
      usageReport,
      ...(ok ? {} : { error: `Usage migration status: ${usageReport.status}` }),
      updatedAt: now(),
    };
    store.saveImportOp({
      spaceId,
      operationId,
      category: 'usage',
      sourceId,
      watermark: report.watermark,
      status: report.status,
      report,
      ...(report.error ? { error: report.error } : {}),
      updatedAt: report.updatedAt,
    });
    finalizeStepProgress(report);
    return report;
  } catch (error) {
    const aborted = controller.signal.aborted;
    const status = aborted ? 'cancelled' : 'failed';
    const report: MigrationImportReport = {
      ok: false,
      category: request.category,
      operationId,
      sourceId,
      status,
      deduplicated: false,
      watermark,
      ...(aborted ? {} : { error: error instanceof Error ? error.message.slice(0, 200) : 'import_failed' }),
      updatedAt: now(),
    };
    store.saveImportOp({
      spaceId,
      operationId,
      category: request.category,
      sourceId,
      watermark,
      status,
      report,
      ...(report.error ? { error: report.error } : {}),
      updatedAt: report.updatedAt,
    });
    finalizeStepProgress(report);
    return report;
  } finally {
    if (activeImports.get(operationId) === controller) {
      activeImports.delete(operationId);
    }
  }
}

export function cancelMigrationImport(input: {
  readonly store: MigrationStore;
  readonly spaceId: string;
  readonly activeImports: Map<string, AbortController>;
  readonly operationId: string;
  readonly now: () => number;
}): CancelImportResult {
  const { store, spaceId, activeImports, operationId, now } = input;
  const trimmed = operationId.trim();
  const active = activeImports.get(trimmed);
  const existing = store.getImportOp(spaceId, trimmed);

  if (existing && existing.status === 'completed') {
    return { operationId: trimmed, cancelled: false, status: 'completed' };
  }

  if (active) {
    active.abort('cancelled_by_owner');
    activeImports.delete(trimmed);
  }

  if (existing || active) {
    store.saveImportOp({
      spaceId,
      operationId: trimmed,
      category: existing?.category ?? 'config',
      sourceId: existing?.sourceId ?? 'cancelled',
      watermark: existing?.watermark,
      status: 'cancelled',
      updatedAt: now(),
    });
    return { operationId: trimmed, cancelled: true, status: 'cancelled' };
  }

  return { operationId: trimmed, cancelled: false, status: 'not_found' };
}
