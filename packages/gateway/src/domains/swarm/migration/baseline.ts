import crypto from 'node:crypto';
import { deriveSpaceId } from '../catalog/index.ts';
import type { CatalogSessionRow } from '../catalog/types.ts';
import type { Caller, Context } from '../contracts.ts';
import { computeDigest, type MigrationStore } from './store.ts';
import type {
  BaselineCutpoint,
  BaselineMismatch,
  BaselineMissingPage,
  BaselineReport,
  ChecklistItemRecord,
  LegacyBaselinePageSource,
  LegacyBaselineSessionItem,
  MigrationCatalogPort,
  RunBaselineInput,
  UpdateChecklistInput,
  UpdateChecklistReport,
} from './types.ts';

function stableCatalogSid(
  catalogSpaceId: string,
  gatewayId: string,
  runtimeId: string,
  nativeWorkspaceId: string,
  nativeSessionId: string,
): string {
  const hash = crypto
    .createHash('sha256')
    .update(JSON.stringify([catalogSpaceId, gatewayId, runtimeId, nativeWorkspaceId, nativeSessionId]))
    .digest('hex')
    .slice(0, 24);
  return `sid_${hash}`;
}

async function fetchAllCatalogSessions(
  catalog: MigrationCatalogPort,
  owner: Caller,
): Promise<{
  readonly sessions: readonly CatalogSessionRow[];
  readonly missingScopes: readonly string[];
  readonly complete: boolean;
}> {
  const seen = new Map<string, CatalogSessionRow>();
  const missingScopes = new Set<string>();
  let allComplete = true;

  for (const collection of ['sessions', 'archives'] as const) {
    let afterAnchor: string | undefined;
    const seenAnchors = new Set<string>();
    let pages = 0;

    while (pages < 500) {
      pages += 1;
      const res = await catalog.handle(
        new Request('http://yuri.internal/api/yuri/swarm/catalog/page', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            collection,
            filter: { includeArchived: true, includeChildren: true },
            ...(afterAnchor ? { afterAnchor } : {}),
            limit: 100,
          }),
        }),
        owner,
      );
      if (!res.ok) {
        allComplete = false;
        missingScopes.add(`catalog:${collection}`);
        break;
      }
      const body = (await res.json()) as {
        complete?: boolean;
        missingScopes?: readonly string[];
        data?: { items?: readonly CatalogSessionRow[]; nextAnchor?: string | null };
      };
      if (body.complete === false) allComplete = false;
      for (const m of body.missingScopes ?? []) missingScopes.add(m);

      for (const item of body.data?.items ?? []) {
        seen.set(item.sid, item);
      }

      const next = body.data?.nextAnchor ?? null;
      if (!next || seenAnchors.has(next)) break;
      seenAnchors.add(next);
      afterAnchor = next;
    }
  }

  return {
    sessions: [...seen.values()],
    missingScopes: [...missingScopes],
    complete: allComplete,
  };
}

function matchCatalogRow(
  item: LegacyBaselineSessionItem,
  bySid: ReadonlyMap<string, CatalogSessionRow>,
  byTitleAndActivity: ReadonlyMap<string, CatalogSessionRow>,
  byActivity: ReadonlyMap<number, readonly CatalogSessionRow[]>,
  byTitle: ReadonlyMap<string, readonly CatalogSessionRow[]>,
  catalogSpaceId: string,
  gatewayId: string,
): CatalogSessionRow | undefined {
  if (item.sid && bySid.has(item.sid)) {
    return bySid.get(item.sid);
  }
  if (item.nativeWorkspaceId) {
    const computed = stableCatalogSid(
      catalogSpaceId,
      gatewayId,
      'default',
      item.nativeWorkspaceId,
      item.nativeSessionId,
    );
    const exact = bySid.get(computed);
    if (exact) return exact;
  }
  if (item.title && item.activityUpdatedAt !== undefined) {
    const hit = byTitleAndActivity.get(`${item.title}\0${item.activityUpdatedAt}`);
    if (hit) return hit;
  }
  if (item.activityUpdatedAt !== undefined) {
    const hits = byActivity.get(item.activityUpdatedAt);
    if (hits && hits.length === 1) return hits[0];
  }
  if (item.title) {
    const hits = byTitle.get(item.title);
    if (hits && hits.length === 1) return hits[0];
  }
  return undefined;
}

export async function runBaselineReconciliation(input: {
  readonly context: Context;
  readonly store: MigrationStore;
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly localGatewayId: string;
  readonly catalog?: MigrationCatalogPort;
  readonly legacyPages?: LegacyBaselinePageSource;
  readonly baselineInput?: RunBaselineInput;
  readonly now: () => number;
}): Promise<BaselineReport> {
  const {
    context,
    store,
    spaceId,
    sourceInstance,
    localGatewayId,
    catalog,
    legacyPages,
    baselineInput,
    now,
  } = input;

  const ts = now();
  const prevState = store.loadBaselineState(spaceId, sourceInstance);
  const prevProgress = store.getProgress(spaceId, sourceInstance, 'baseline');
  const generation = prevProgress.generation + 1;
  const reset = baselineInput?.resetCursor === true;
  const shouldResume = !reset && baselineInput?.resume !== false && prevState !== null && !prevState.complete;

  const owner: Caller = { principal: context.network.self, signal: new AbortController().signal };

  // 1) Capture or reuse stable cutpoint, then sync catalog and catch up events from cutpoint
  let cutpoint: BaselineCutpoint | null = shouldResume ? prevState.cutpoint : null;
  let caughtUpEvents = shouldResume ? prevState.caughtUpEvents : 0;
  const incompletePartitions = new Set<string>(shouldResume ? prevState.incompletePartitions : []);

  if (!shouldResume) {
    if (legacyPages?.captureCutpoint) {
      cutpoint = await legacyPages.captureCutpoint();
    } else {
      cutpoint = { eventSeq: 0, capturedAt: ts };
    }

    if (catalog?.syncFromLocal) {
      const syncResult = await catalog.syncFromLocal({
        directories: baselineInput?.directories,
        includeArchived: true,
        includeChildren: true,
      });
      for (const p of syncResult.partialDirectories) {
        incompletePartitions.add(`dir:${p}`);
      }
    }

    if (cutpoint && legacyPages?.catchUpEvents && catalog?.ingestSourceEvent) {
      const events = await legacyPages.catchUpEvents(cutpoint.eventSeq);
      for (const ev of events) {
        await catalog.ingestSourceEvent(ev);
        caughtUpEvents += 1;
      }
    }
  }

  // 2) Fetch current catalog projection (never mutating or deleting anything on missing legacy pages!)
  let catalogSessions: readonly CatalogSessionRow[] = [];
  if (catalog) {
    const fetched = await fetchAllCatalogSessions(catalog, owner);
    catalogSessions = fetched.sessions;
    for (const ms of fetched.missingScopes) {
      incompletePartitions.add(ms);
    }
  }

  const catalogSpaceId = deriveSpaceId(context.network.self);
  const bySid = new Map<string, CatalogSessionRow>();
  const byTitleAndActivity = new Map<string, CatalogSessionRow>();
  const byActivity = new Map<number, CatalogSessionRow[]>();
  const byTitle = new Map<string, CatalogSessionRow[]>();
  const catalogOrderIndex = new Map<string, number>();

  catalogSessions.forEach((row, idx) => {
    bySid.set(row.sid, row);
    catalogOrderIndex.set(row.sid, idx);
    byTitleAndActivity.set(`${row.title}\0${row.activityUpdatedAt}`, row);
    const actList = byActivity.get(row.activityUpdatedAt) ?? [];
    actList.push(row);
    byActivity.set(row.activityUpdatedAt, actList);
    const titleList = byTitle.get(row.title) ?? [];
    titleList.push(row);
    byTitle.set(row.title, titleList);
  });

  // 3) Resumable page-by-page verification against legacy source
  let cursor: string | null = shouldResume ? prevState.nextCursor : null;
  let pagesVerified = shouldResume ? prevState.pagesVerified : 0;
  let itemsVerified = shouldResume ? prevState.itemsVerified : 0;
  const mismatches: BaselineMismatch[] = shouldResume ? [...prevState.mismatches] : [];
  const missingPages: BaselineMissingPage[] = [];
  const seenCursors = new Set<string>();
  const pageLimit = Math.max(1, Math.min(baselineInput?.pageLimit ?? 50, 500));
  const maxPages = Math.max(1, baselineInput?.maxPages ?? 500);
  let complete = false;

  if (!legacyPages) {
    incompletePartitions.add('legacy_pages_missing');
    complete = false;
  } else {
    let pagesThisRun = 0;
    while (pagesThisRun < maxPages) {
      const currentCursor = cursor;
      pagesThisRun += 1;
      try {
        const page = await legacyPages.listPage({
          sourceInstance,
          cursor: currentCursor,
          limit: pageLimit,
        });

        if (page.truncated) {
          missingPages.push({
            cursor: currentCursor,
            pageIndex: pagesVerified,
            reason: 'legacy_page_truncated',
            failedAt: now(),
          });
          break;
        }

        let prevCatalogOrder = -1;
        for (const item of page.items) {
          itemsVerified += 1;
          if (!catalog) continue;
          const match = matchCatalogRow(
            item,
            bySid,
            byTitleAndActivity,
            byActivity,
            byTitle,
            catalogSpaceId,
            localGatewayId,
          );
          if (!match) {
            mismatches.push({
              nativeSessionId: item.nativeSessionId,
              field: 'missing_in_catalog',
              legacyValue: item.title ?? item.nativeSessionId,
              catalogValue: null,
            });
            continue;
          }

          if (item.archivedAt !== undefined && Boolean(item.archivedAt > 0) !== Boolean(match.archivedAt > 0)) {
            mismatches.push({
              nativeSessionId: item.nativeSessionId,
              sid: match.sid,
              field: 'archivedAt',
              legacyValue: item.archivedAt,
              catalogValue: match.archivedAt,
            });
          }
          if (item.readWatermark !== undefined && item.readWatermark !== match.readWatermark) {
            mismatches.push({
              nativeSessionId: item.nativeSessionId,
              sid: match.sid,
              field: 'readWatermark',
              legacyValue: item.readWatermark,
              catalogValue: match.readWatermark,
            });
          }
          if (item.manualUnread !== undefined && item.manualUnread !== match.manualUnread) {
            mismatches.push({
              nativeSessionId: item.nativeSessionId,
              sid: match.sid,
              field: 'manualUnread',
              legacyValue: item.manualUnread,
              catalogValue: match.manualUnread,
            });
          }
          if (item.contentRevision !== undefined && item.contentRevision !== match.contentRevision) {
            mismatches.push({
              nativeSessionId: item.nativeSessionId,
              sid: match.sid,
              field: 'contentRevision',
              legacyValue: item.contentRevision,
              catalogValue: match.contentRevision,
            });
          }
          const catOrder = catalogOrderIndex.get(match.sid);
          if (
            item.sortOrder !== undefined &&
            catOrder !== undefined &&
            match.archivedAt === 0 &&
            prevCatalogOrder >= 0 &&
            catOrder < prevCatalogOrder
          ) {
            mismatches.push({
              nativeSessionId: item.nativeSessionId,
              sid: match.sid,
              field: 'order',
              legacyValue: item.sortOrder,
              catalogValue: catOrder,
            });
          }
          if (catOrder !== undefined && match.archivedAt === 0) {
            prevCatalogOrder = catOrder;
          }
        }

        pagesVerified += 1;
        const nextCursor = page.nextCursor;

        if (nextCursor && (nextCursor === currentCursor || seenCursors.has(nextCursor))) {
          missingPages.push({
            cursor: nextCursor,
            pageIndex: pagesVerified,
            reason: 'repeated_cursor',
            failedAt: now(),
          });
          cursor = nextCursor;
          break;
        }
        if (nextCursor) {
          seenCursors.add(nextCursor);
        }
        cursor = nextCursor;

        // Persist checkpoint after EVERY verified page so forced exit can resume cleanly!
        store.saveBaselineState({
          spaceId,
          sourceInstance,
          cutpoint,
          caughtUpEvents,
          pagesVerified,
          itemsVerified,
          nextCursor: cursor,
          complete: cursor === null && missingPages.length === 0 && incompletePartitions.size === 0,
          missingPages,
          incompletePartitions: [...incompletePartitions],
          mismatches,
          generation,
          updatedAt: now(),
        });
        store.saveProgress({
          spaceId,
          sourceInstance,
          step: 'baseline',
          status: cursor === null ? 'completed' : 'in_progress',
          cursor,
          generation,
          summary: {
            pagesVerified,
            itemsVerified,
            mismatchCount: mismatches.length,
            missingPageCount: missingPages.length,
          },
          updatedAt: now(),
        });

        if (cursor === null) {
          complete = missingPages.length === 0 && incompletePartitions.size === 0;
          break;
        }
      } catch (error) {
        missingPages.push({
          cursor: currentCursor,
          pageIndex: pagesVerified,
          reason: error instanceof Error ? error.message.slice(0, 200) : 'page_read_failed',
          failedAt: now(),
        });
        // Preserve cursor at failing page so next run resumes right here!
        cursor = currentCursor;
        break;
      }
    }
  }

  const finalComplete = complete && missingPages.length === 0 && incompletePartitions.size === 0 && cursor === null;
  const finishedAt = now();

  store.saveBaselineState({
    spaceId,
    sourceInstance,
    cutpoint,
    caughtUpEvents,
    pagesVerified,
    itemsVerified,
    nextCursor: cursor,
    complete: finalComplete,
    missingPages,
    incompletePartitions: [...incompletePartitions],
    mismatches,
    generation,
    updatedAt: finishedAt,
  });

  store.saveProgress({
    spaceId,
    sourceInstance,
    step: 'baseline',
    status: finalComplete ? 'completed' : 'partial',
    cursor,
    generation,
    digest: computeDigest({
      cutpoint,
      pagesVerified,
      itemsVerified,
      missingPages: missingPages.length,
      mismatches: mismatches.length,
    }),
    summary: {
      pagesVerified,
      itemsVerified,
      caughtUpEvents,
      mismatchCount: mismatches.length,
      missingPageCount: missingPages.length,
      incompletePartitions: [...incompletePartitions],
    },
    ...(missingPages.length > 0 ? { error: `Missing ${missingPages.length} baseline page(s)` } : {}),
    updatedAt: finishedAt,
  });

  // Zero session transcripts are copied automatically during baseline; count only user-applied checklist items.
  const checklist = store.listChecklist(spaceId, sourceInstance);
  const copiedContentCount = checklist.filter(
    (c) => (c.category === 'session_content' || c.category === 'project_content') && c.status === 'applied',
  ).length;

  return {
    spaceId,
    sourceInstance,
    generation,
    primaryCommandWriter: 'legacy',
    cutpoint,
    caughtUpEvents,
    pagesVerified,
    itemsVerified,
    nextCursor: cursor,
    complete: finalComplete,
    missingPages,
    incompletePartitions: [...incompletePartitions],
    mismatches,
    copiedContentCount,
    updatedAt: finishedAt,
  };
}

export async function applyChecklistUpdate(input: {
  readonly store: MigrationStore;
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly update: UpdateChecklistInput;
  readonly replicateSelectedContent?: (
    item: ChecklistItemRecord,
  ) => Promise<{ readonly copied: boolean; readonly bytes?: number; readonly reason?: string }>;
  readonly now: () => number;
}): Promise<UpdateChecklistReport> {
  const { store, spaceId, sourceInstance, update, replicateSelectedContent, now } = input;
  const ts = now();

  const existing = new Map<string, ChecklistItemRecord>();
  for (const item of store.listChecklist(spaceId, sourceInstance)) {
    existing.set(`${item.category}\0${item.itemId}`, item);
  }

  for (const sel of update.selections) {
    if (!sel.itemId || !sel.itemId.trim()) continue;
    const prev = existing.get(`${sel.category}\0${sel.itemId}`);
    const excluded = sel.excluded === true || !sel.selected;
    const nextRecord: ChecklistItemRecord = {
      spaceId,
      sourceInstance,
      itemId: sel.itemId.trim(),
      category: sel.category,
      selected: sel.selected && !sel.excluded,
      excluded,
      ...(sel.reason ? { reason: sel.reason } : prev?.reason ? { reason: prev.reason } : {}),
      status: excluded ? 'excluded' : prev?.status === 'applied' ? 'applied' : 'pending',
      ...(prev?.bytesCopied !== undefined ? { bytesCopied: prev.bytesCopied } : {}),
      updatedAt: ts,
    };
    store.upsertChecklistItem(nextRecord);
  }

  let appliedCount = 0;
  let failedCount = 0;

  if (update.applySelectedContent && replicateSelectedContent) {
    const allItems = store.listChecklist(spaceId, sourceInstance);
    for (const item of allItems) {
      if (item.category !== 'session_content' && item.category !== 'project_content') continue;
      if (!item.selected || item.excluded || item.status === 'applied') continue;
      try {
        const res = await replicateSelectedContent(item);
        if (res.copied) {
          store.upsertChecklistItem({
            ...item,
            status: 'applied',
            ...(res.bytes !== undefined ? { bytesCopied: res.bytes } : {}),
            updatedAt: now(),
          });
          appliedCount += 1;
        } else {
          store.upsertChecklistItem({
            ...item,
            status: 'failed',
            reason: res.reason ?? item.reason ?? 'replication_rejected',
            updatedAt: now(),
          });
          failedCount += 1;
        }
      } catch (error) {
        store.upsertChecklistItem({
          ...item,
          status: 'failed',
          reason: error instanceof Error ? error.message.slice(0, 200) : 'replication_failed',
          updatedAt: now(),
        });
        failedCount += 1;
      }
    }
  }

  return {
    checklist: store.listChecklist(spaceId, sourceInstance),
    appliedCount,
    failedCount,
  };
}
