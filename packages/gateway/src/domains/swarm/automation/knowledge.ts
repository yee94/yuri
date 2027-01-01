import crypto from 'node:crypto';
import type {
  AutomationOptions,
  Caller,
  CatalogSourceRef,
  ConflictBranch,
  ForgetMemoryInput,
  ForgetMemoryReport,
  JobRecord,
  JobResultPayload,
  KnowledgeEntityType,
  KnowledgeIndexItem,
  KnowledgeListFilter,
  KnowledgeListResult,
  KnowledgeMutateInput,
  KnowledgeMutateOutcome,
  KnowledgeSearchHit,
  KnowledgeSearchQuery,
  KnowledgeSearchResult,
  KnowledgeServiceApi,
  MatterHistoryEvent,
  MatterLinkRef,
  MatterRecord,
  MatterStatus,
  MemoryRecord,
  MemorySourceRef,
  MutationOrigin,
  RestoreMemoryInput,
  SessionInvalidationInput,
  SummaryEvidenceRef,
  SummaryRecord,
  SwarmContext,
  TurnRange,
} from './contracts.ts';
import type { AutomationStore } from './store.ts';
import { asString, isRecord } from './engine.ts';

export function memoryPartitionScope(scope: string): string {
  return scope === 'account' ? 'swarm.knowledge.memory.account' : `swarm.knowledge.memory.project.${scope}`;
}

export function matterPartitionScope(projectId: string): string {
  return `swarm.knowledge.matter.${projectId}`;
}

export function summaryPartitionScope(projectId: string): string {
  return `swarm.knowledge.summary.${projectId}`;
}

function catalogRef(ref: CatalogSourceRef): CatalogSourceRef {
  return ref.catalogSid && ref.catalogProjectId ? { catalogSid: ref.catalogSid, catalogProjectId: ref.catalogProjectId } : {};
}

function dedupeSources(list: ReadonlyArray<MemorySourceRef>): MemorySourceRef[] {
  const out = new Map<string, MemorySourceRef>();
  for (const s of list) {
    const k = `${s.sid}::${s.messageId}::${s.inputRevision}`;
    if (!out.has(k) || s.catalogSid) out.set(k, { sid: s.sid, messageId: s.messageId, inputRevision: s.inputRevision, ...catalogRef(s) });
  }
  return [...out.values()];
}

function dedupeMatterLinks(list: ReadonlyArray<MatterLinkRef>): MatterLinkRef[] {
  const byKey = new Map<string, MatterLinkRef>();
  for (const link of list) {
    const k = `${link.sid}::${link.turnId}`;
    const prev = byKey.get(k);
    if (!prev) {
      byKey.set(k, {
        sid: link.sid,
        turnId: link.turnId,
        ...catalogRef(link),
        ...(link.inputRevision ? { inputRevision: link.inputRevision } : {}),
        ...(link.invalidated ? { invalidated: true } : {}),
      });
    } else {
      byKey.set(k, {
        sid: prev.sid,
        turnId: prev.turnId,
        ...catalogRef(prev),
        ...catalogRef(link),
        ...(link.inputRevision ?? prev.inputRevision ? { inputRevision: link.inputRevision ?? prev.inputRevision } : {}),
        ...(prev.invalidated || link.invalidated ? { invalidated: true } : {}),
      });
    }
  }
  return [...byKey.values()];
}

function makeSnippet(text: string, query: string): string {
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  const idx = q ? lower.indexOf(q) : 0;
  if (idx < 0) return text.slice(0, 160);
  const start = Math.max(0, idx - 40);
  return text.slice(start, start + 180);
}

interface ReplicatedMemoryEnvelope {
  readonly kind: 'memory';
  readonly record: MemoryRecord;
  readonly barriers?: ReadonlyArray<MemorySourceRef & { forgottenRevision: number }>;
}

interface ReplicatedMatterEnvelope {
  readonly kind: 'matter';
  readonly record: MatterRecord;
}

interface ReplicatedSummaryEnvelope {
  readonly kind: 'summary';
  readonly record: SummaryRecord;
}

type ReplicatedKnowledgeEnvelope =
  | ReplicatedMemoryEnvelope
  | ReplicatedMatterEnvelope
  | ReplicatedSummaryEnvelope;

function parseEnvelope(raw: string | null | undefined): ReplicatedKnowledgeEnvelope | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as ReplicatedKnowledgeEnvelope;
    if (parsed && typeof parsed === 'object' && 'kind' in parsed && 'record' in parsed) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export interface KnowledgeModuleDeps {
  readonly context: SwarmContext;
  readonly options: AutomationOptions;
  readonly getStore: () => AutomationStore;
  readonly ensureReady: () => Promise<void>;
  readonly flushOutbox: () => Promise<number>;
  readonly cancelJobsForSessionSources: (sid: string, messageIds?: readonly string[]) => Promise<readonly string[]>;
}

export interface KnowledgeModule {
  readonly api: KnowledgeServiceApi;
  readonly applyProposedChangesInTx: (
    store: AutomationStore,
    job: JobRecord,
    result: JobResultPayload,
    now: number,
  ) => void;
  readonly onReplicaUpdated: (scope: string, keys: readonly string[]) => void;
  readonly hydrateFromReplica: () => void;
}

export function createKnowledgeModule(deps: KnowledgeModuleDeps): KnowledgeModule {
  const { context, options, getStore, ensureReady, flushOutbox, cancelJobsForSessionSources } = deps;
  const clock = options.clock ?? (() => Date.now());
  const recallCache = new Map<string, string>();

  const updateRecallCache = (entityType: KnowledgeEntityType, id: string, searchableText: string | null) => {
    const key = `${entityType}:${id}`;
    if (searchableText === null) {
      recallCache.delete(key);
    } else {
      recallCache.set(key, searchableText);
    }
  };

  const canAccessAccount = (caller: Caller): boolean =>
    caller.principal.accountId === context.network.self.accountId;

  const canAccessProject = (
    caller: Caller,
    projectId: string | undefined,
    op: 'list' | 'read' | 'mutate' | 'search',
  ): boolean => {
    if (!canAccessAccount(caller)) return false;
    if (!projectId || projectId === 'account') return true;
    if (options.authPolicy?.canAccessProject) {
      return options.authPolicy.canAccessProject(caller.principal, projectId, op);
    }
    return true;
  };

  const canAccessAgent = (
    caller: Caller,
    scope: string,
    agentKey: string | undefined,
    op: 'list' | 'read' | 'mutate' | 'search',
  ): boolean => {
    if (!canAccessAccount(caller)) return false;
    if (options.authPolicy?.canAccessAgent) {
      return options.authPolicy.canAccessAgent(caller.principal, scope, agentKey, op);
    }
    return true;
  };

  const canMutateLockedField = (
    caller: Caller,
    origin: MutationOrigin,
    matterId: string,
    field: string,
  ): boolean => {
    if (origin !== 'human') return false;
    if (options.authPolicy?.isLockedFieldAuthorized) {
      return options.authPolicy.isLockedFieldAuthorized(caller.principal, matterId, field);
    }
    return true;
  };

  const enqueueMemorySync = (store: AutomationStore, record: MemoryRecord, now: number) => {
    const barriers = store.listForgottenBarriersForMemory(record.id);
    const envelope: ReplicatedMemoryEnvelope = {
      kind: 'memory',
      record,
      ...(barriers.length > 0 ? { barriers } : {}),
    };
    store.enqueueOutbox(memoryPartitionScope(record.scope), `memory/${record.id}`, JSON.stringify(envelope), now);
    if (record.status === 'active') {
      updateRecallCache('memory', record.id, `${record.kind} ${record.body}`);
    } else {
      updateRecallCache('memory', record.id, null);
    }
  };

  const enqueueMatterSync = (store: AutomationStore, record: MatterRecord, now: number) => {
    const envelope: ReplicatedMatterEnvelope = { kind: 'matter', record };
    store.enqueueOutbox(matterPartitionScope(record.projectId), `matter/${record.id}`, JSON.stringify(envelope), now);
    updateRecallCache('matter', record.id, `${record.title} ${record.progress} ${record.status}`);
  };

  const enqueueSummarySync = (store: AutomationStore, record: SummaryRecord, now: number) => {
    const envelope: ReplicatedSummaryEnvelope = { kind: 'summary', record };
    store.enqueueOutbox(summaryPartitionScope(record.projectId), `summary/${record.id}`, JSON.stringify(envelope), now);
    if (record.status === 'active') {
      updateRecallCache('summary', record.id, [...record.conclusions, ...record.remaining].join(' '));
    } else {
      updateRecallCache('summary', record.id, null);
    }
  };

  // -------------------------------------------------------------------------
  // Core transactional mutations (shared by API & Y7 job commits)
  // -------------------------------------------------------------------------

  const mutateMemoryInTx = (
    store: AutomationStore,
    actor: string,
    input: {
      id: string;
      operationId: string;
      expectedRevision: number;
      origin: MutationOrigin;
      patch: Record<string, unknown>;
    },
    now: number,
  ): KnowledgeMutateOutcome => {
    const existingOp = store.getMutationOp(input.operationId);
    if (existingOp) {
      const parsed = JSON.parse(existingOp.outcomeJson) as KnowledgeMutateOutcome;
      return { ...parsed, deduplicated: true };
    }

    const existing = store.getMemory(input.id);
    const patchSources = Array.isArray(input.patch.sources)
      ? (input.patch.sources as MemorySourceRef[])
      : [];

    // Anti-resurrection check: if any source matches a forgotten barrier, reject
    for (const src of patchSources) {
      const barrier = store.hasForgottenBarrierForSource(src);
      if (barrier) {
        const outcome: KnowledgeMutateOutcome = {
          applied: false,
          rejectedReason: `forgotten_source_barrier:${barrier.memoryId}@${barrier.forgottenRevision}`,
          revision: existing?.revision ?? 0,
        };
        store.recordMutationOp(input.operationId, 'memory', input.id, JSON.stringify(outcome), now);
        return outcome;
      }
    }

    // Forgetting strictly wins over concurrent/late edits; restore requires explicit restore()
    if (existing && existing.status === 'forgotten') {
      const outcome: KnowledgeMutateOutcome = {
        applied: false,
        rejectedReason: `memory_forgotten@${existing.forgottenRevision ?? existing.revision}`,
        revision: existing.revision,
      };
      store.recordMutationOp(input.operationId, 'memory', input.id, JSON.stringify(outcome), now);
      return outcome;
    }

    if (!existing) {
      const scope = asString(input.patch.scope) ?? asString(input.patch.projectId) ?? 'account';
      const kind = asString(input.patch.kind) ?? 'fact';
      const body = asString(input.patch.body) ?? '';
      const agentKey = asString(input.patch.agentKey);
      const record: MemoryRecord = {
        id: input.id,
        scope,
        ...(agentKey ? { agentKey } : {}),
        kind,
        body,
        revision: 1,
        sources: dedupeSources(patchSources),
        conflictBranches: [],
        status: 'active',
        updatedAt: now,
        updatedBy: actor,
        lastOrigin: input.origin,
      };
      store.upsertMemory(record);
      enqueueMemorySync(store, record, now);
      const outcome: KnowledgeMutateOutcome = { applied: true, revision: 1, record };
      store.recordMutationOp(input.operationId, 'memory', input.id, JSON.stringify(outcome), now);
      return outcome;
    }

    // Human edits strictly take precedence over stale automated results
    if (input.origin === 'auto' && input.expectedRevision < existing.revision) {
      const outcome: KnowledgeMutateOutcome = {
        applied: false,
        rejectedReason: 'stale_auto_revision',
        revision: existing.revision,
        record: existing,
      };
      store.recordMutationOp(input.operationId, 'memory', input.id, JSON.stringify(outcome), now);
      return outcome;
    }

    const nextBody = typeof input.patch.body === 'string' ? input.patch.body : undefined;
    const nextKind = asString(input.patch.kind);
    const mergedSources = dedupeSources([...existing.sources, ...patchSources]);

    // Conflicting concurrent body edit -> keep conflict branch and pause auto-adoption
    if (
      nextBody !== undefined &&
      nextBody !== existing.body &&
      input.expectedRevision < existing.revision
    ) {
      const branch: ConflictBranch = {
        branchId: `br_${crypto.randomUUID()}`,
        field: 'body',
        value: nextBody,
        baseRevision: input.expectedRevision,
        origin: input.origin,
        operationId: input.operationId,
        actor,
        createdAt: now,
      };
      const updated: MemoryRecord = {
        ...existing,
        sources: mergedSources,
        conflictBranches: [...existing.conflictBranches, branch],
        updatedAt: now,
      };
      store.upsertMemory(updated);
      enqueueMemorySync(store, updated, now);
      const outcome: KnowledgeMutateOutcome = {
        applied: false,
        conflicted: true,
        revision: updated.revision,
        conflictBranches: updated.conflictBranches,
        record: updated,
      };
      store.recordMutationOp(input.operationId, 'memory', input.id, JSON.stringify(outcome), now);
      return outcome;
    }

    const updated: MemoryRecord = {
      ...existing,
      kind: nextKind ?? existing.kind,
      body: nextBody ?? existing.body,
      sources: mergedSources,
      revision: existing.revision + 1,
      updatedAt: now,
      updatedBy: actor,
      lastOrigin: input.origin,
    };
    store.upsertMemory(updated);
    enqueueMemorySync(store, updated, now);
    const outcome: KnowledgeMutateOutcome = { applied: true, revision: updated.revision, record: updated };
    store.recordMutationOp(input.operationId, 'memory', input.id, JSON.stringify(outcome), now);
    return outcome;
  };

  const mutateMatterInTx = (
    store: AutomationStore,
    caller: Caller,
    input: {
      id: string;
      operationId: string;
      expectedRevision: number;
      origin: MutationOrigin;
      patch: Record<string, unknown>;
    },
    now: number,
  ): KnowledgeMutateOutcome => {
    const existingOp = store.getMutationOp(input.operationId);
    if (existingOp) {
      const parsed = JSON.parse(existingOp.outcomeJson) as KnowledgeMutateOutcome;
      return { ...parsed, deduplicated: true };
    }

    const actor = caller.principal.instanceId;
    const existing = store.getMatter(input.id);
    const patchLinks = Array.isArray(input.patch.links) ? (input.patch.links as MatterLinkRef[]) : [];

    if (!existing) {
      const projectId = asString(input.patch.projectId) ?? 'default';
      const title = asString(input.patch.title) ?? 'Untitled matter';
      const progress = typeof input.patch.progress === 'string' ? input.patch.progress : '';
      const status = (asString(input.patch.status) as MatterStatus | undefined) ?? 'open';
      const lockedFields =
        input.origin === 'human' && Array.isArray(input.patch.lockedFields)
          ? (input.patch.lockedFields as string[]).filter((f) => typeof f === 'string')
          : [];
      const historyEvent: MatterHistoryEvent = {
        eventId: `hev_${crypto.randomUUID()}`,
        revision: 1,
        at: now,
        actor,
        origin: input.origin,
        operationId: input.operationId,
        changedFields: ['title', 'progress', 'status', ...(lockedFields.length ? ['lockedFields'] : [])],
        status,
      };
      const record: MatterRecord = {
        id: input.id,
        projectId,
        title,
        progress,
        status,
        lockedFields,
        links: dedupeMatterLinks(patchLinks),
        revision: 1,
        historyRefs: [historyEvent],
        conflictBranches: [],
        updatedAt: now,
        updatedBy: actor,
        lastOrigin: input.origin,
      };
      store.upsertMatter(record);
      enqueueMatterSync(store, record, now);
      const outcome: KnowledgeMutateOutcome = { applied: true, revision: 1, record };
      store.recordMutationOp(input.operationId, 'matter', input.id, JSON.stringify(outcome), now);
      return outcome;
    }

    // Human edits strictly take precedence over stale automated updates
    if (input.origin === 'auto' && input.expectedRevision < existing.revision) {
      const outcome: KnowledgeMutateOutcome = {
        applied: false,
        rejectedReason: 'stale_auto_revision',
        revision: existing.revision,
        record: existing,
      };
      store.recordMutationOp(input.operationId, 'matter', input.id, JSON.stringify(outcome), now);
      return outcome;
    }

    // Determine fields modified since caller's expectedRevision for field-level merge vs conflict detection
    const touchedSinceBase = new Set<string>();
    if (input.expectedRevision < existing.revision) {
      for (const h of existing.historyRefs) {
        if (h.revision > input.expectedRevision) {
          for (const f of h.changedFields) touchedSinceBase.add(f);
        }
      }
    }

    const lockedSet = new Set(existing.lockedFields);
    let nextTitle = existing.title;
    let nextProgress = existing.progress;
    let nextStatus = existing.status;
    let nextLockedFields = [...existing.lockedFields];
    const changedFields: string[] = [];
    const newConflicts: ConflictBranch[] = [];

    // Update lockedFields only when human & authorized
    if (Array.isArray(input.patch.lockedFields) && input.origin === 'human') {
      const requested = (input.patch.lockedFields as unknown[]).filter(
        (f): f is string => typeof f === 'string',
      );
      if (canMutateLockedField(caller, input.origin, existing.id, 'lockedFields')) {
        nextLockedFields = [...new Set(requested)];
        changedFields.push('lockedFields');
      }
    }

    const tryField = (
      field: 'title' | 'progress' | 'status',
      incoming: string | undefined,
      currentVal: string,
      applyFn: (v: string) => void,
    ) => {
      if (incoming === undefined || incoming === currentVal) return;
      if (lockedSet.has(field) && !canMutateLockedField(caller, input.origin, existing.id, field)) {
        // Locked field cannot be modified by automated or unauthorized caller
        return;
      }
      if (input.expectedRevision < existing.revision && touchedSinceBase.has(field)) {
        newConflicts.push({
          branchId: `br_${crypto.randomUUID()}`,
          field,
          value: incoming,
          baseRevision: input.expectedRevision,
          origin: input.origin,
          operationId: input.operationId,
          actor,
          createdAt: now,
        });
        return;
      }
      applyFn(incoming);
      changedFields.push(field);
    };

    tryField('title', asString(input.patch.title), existing.title, (v) => {
      nextTitle = v;
    });
    tryField(
      'progress',
      typeof input.patch.progress === 'string' ? input.patch.progress : undefined,
      existing.progress,
      (v) => {
        nextProgress = v;
      },
    );
    tryField('status', asString(input.patch.status), existing.status, (v) => {
      nextStatus = v as MatterStatus;
    });

    const mergedLinks = dedupeMatterLinks([...existing.links, ...patchLinks]);
    const linksChanged = mergedLinks.length !== existing.links.length;
    if (linksChanged) changedFields.push('links');

    if (newConflicts.length > 0 && changedFields.length === 0) {
      const withConflicts: MatterRecord = {
        ...existing,
        conflictBranches: [...existing.conflictBranches, ...newConflicts],
        updatedAt: now,
      };
      store.upsertMatter(withConflicts);
      enqueueMatterSync(store, withConflicts, now);
      const outcome: KnowledgeMutateOutcome = {
        applied: false,
        conflicted: true,
        revision: existing.revision,
        conflictBranches: withConflicts.conflictBranches,
        record: withConflicts,
      };
      store.recordMutationOp(input.operationId, 'matter', input.id, JSON.stringify(outcome), now);
      return outcome;
    }

    if (changedFields.length === 0) {
      const outcome: KnowledgeMutateOutcome = {
        applied: true,
        revision: existing.revision,
        record: existing,
      };
      store.recordMutationOp(input.operationId, 'matter', input.id, JSON.stringify(outcome), now);
      return outcome;
    }

    const nextRevision = existing.revision + 1;
    const historyEvent: MatterHistoryEvent = {
      eventId: `hev_${crypto.randomUUID()}`,
      revision: nextRevision,
      at: now,
      actor,
      origin: input.origin,
      operationId: input.operationId,
      changedFields,
      ...(changedFields.includes('status') ? { status: nextStatus } : {}),
    };

    const updated: MatterRecord = {
      ...existing,
      title: nextTitle,
      progress: nextProgress,
      status: nextStatus,
      lockedFields: nextLockedFields,
      links: mergedLinks,
      revision: nextRevision,
      historyRefs: [...existing.historyRefs, historyEvent],
      conflictBranches: [...existing.conflictBranches, ...newConflicts],
      updatedAt: now,
      updatedBy: actor,
      lastOrigin: input.origin,
    };
    store.upsertMatter(updated);
    enqueueMatterSync(store, updated, now);
    const outcome: KnowledgeMutateOutcome = {
      applied: true,
      ...(newConflicts.length > 0 ? { conflicted: true, conflictBranches: updated.conflictBranches } : {}),
      revision: updated.revision,
      record: updated,
    };
    store.recordMutationOp(input.operationId, 'matter', input.id, JSON.stringify(outcome), now);
    return outcome;
  };

  const mutateSummaryInTx = (
    store: AutomationStore,
    input: {
      id: string;
      operationId: string;
      expectedRevision: number;
      patch: Record<string, unknown>;
      jobId?: string;
    },
    now: number,
  ): KnowledgeMutateOutcome => {
    const existingOp = store.getMutationOp(input.operationId);
    if (existingOp) {
      const parsed = JSON.parse(existingOp.outcomeJson) as KnowledgeMutateOutcome;
      return { ...parsed, deduplicated: true };
    }
    const existing = store.getSummary(input.id);
    const sid = asString(input.patch.sid) ?? existing?.sid ?? '';
    const projectId = asString(input.patch.projectId) ?? existing?.projectId ?? 'default';
    const range = (isRecord(input.patch.range) ? (input.patch.range as unknown as TurnRange) : existing?.range) ?? {
      from: '',
      to: '',
      fromOrder: 0,
      toOrder: 0,
    };
    const inputRevision = asString(input.patch.inputRevision) ?? existing?.inputRevision ?? '';
    const recipeVersion = asString(input.patch.recipeVersion) ?? existing?.recipeVersion ?? 'v1';
    const conclusions = Array.isArray(input.patch.conclusions)
      ? (input.patch.conclusions as string[])
      : (existing?.conclusions ?? []);
    const remaining = Array.isArray(input.patch.remaining)
      ? (input.patch.remaining as string[])
      : (existing?.remaining ?? []);
    const evidenceRefs = Array.isArray(input.patch.evidenceRefs)
      ? (input.patch.evidenceRefs as SummaryEvidenceRef[])
      : (existing?.evidenceRefs ?? []);
    const status =
      (asString(input.patch.status) as SummaryRecord['status'] | undefined) ?? existing?.status ?? 'active';

    const record: SummaryRecord = {
      id: input.id,
      sid,
      projectId,
      range,
      inputRevision,
      recipeVersion,
      conclusions,
      remaining,
      evidenceRefs,
      status,
      ...(input.jobId ?? existing?.jobId ? { jobId: input.jobId ?? existing?.jobId } : {}),
      revision: (existing?.revision ?? 0) + 1,
      updatedAt: now,
    };
    store.upsertSummary(record);
    enqueueSummarySync(store, record, now);
    const outcome: KnowledgeMutateOutcome = { applied: true, revision: record.revision, record };
    store.recordMutationOp(input.operationId, 'summary', input.id, JSON.stringify(outcome), now);
    return outcome;
  };

  // -------------------------------------------------------------------------
  // Y7 -> Y8 transactional application
  // -------------------------------------------------------------------------

  const applyProposedChangesInTx = (
    store: AutomationStore,
    job: JobRecord,
    result: JobResultPayload,
    now: number,
  ): void => {
    const systemCaller: Caller = {
      principal: context.network.self,
      signal: new AbortController().signal,
    };
    const changes = result.proposedChanges;
    const source = options.resolveKnowledgeSource?.(job.sid);
    const link = <T extends { sid: string }>(ref: T) => source && ref.sid === job.sid ? { ...ref, ...source } : ref;
    const isHistoricalBackfill = Boolean(job.batchId || job.purpose?.startsWith('memory_backfill:'));

    if (changes.memories) {
      for (const mem of changes.memories) {
        // Only explicitly selected/shared long-term facts enter the shared collection
        if (mem.shared === false || (mem.kind === 'contact_private' && mem.shared !== true)) {
          continue;
        }
        const existingMem = store.getMemory(mem.id);
        // Historical backfill must never overwrite human edits or newer active decisions
        if (isHistoricalBackfill && existingMem && (existingMem.lastOrigin === 'human' || existingMem.status === 'active')) {
          continue;
        }
        const expectedRev =
          mem.expectedRevision ??
          result.expectedEntityVersions[`memory:${mem.id}`] ??
          existingMem?.revision ??
          0;
        mutateMemoryInTx(
          store,
          context.network.self.instanceId,
          {
            id: mem.id,
            operationId: `job:${job.jobId}:mem:${mem.id}`,
            expectedRevision: expectedRev,
            origin: 'auto',
            patch: {
              scope: mem.scope,
              agentKey: mem.agentKey,
              kind: mem.kind,
              body: mem.body,
              sources: mem.sources?.map(link),
            },
          },
          now,
        );
      }
    }

    if (changes.matters) {
      for (const mat of changes.matters) {
        const existingMat = store.getMatter(mat.id);
        // Historical backfill must never overwrite human edits or revive completed/archived matters
        if (
          isHistoricalBackfill &&
          existingMat &&
          (existingMat.lastOrigin === 'human' || existingMat.status === 'done' || existingMat.status === 'archived')
        ) {
          continue;
        }
        const expectedRev =
          mat.expectedRevision ??
          result.expectedEntityVersions[`matter:${mat.id}`] ??
          existingMat?.revision ??
          0;
        mutateMatterInTx(
          store,
          systemCaller,
          {
            id: mat.id,
            operationId: `job:${job.jobId}:mat:${mat.id}`,
            expectedRevision: expectedRev,
            origin: 'auto',
            patch: {
              projectId: mat.projectId,
              title: mat.title,
              progress: mat.progress,
              status: mat.status,
              links: mat.links?.map(link),
            },
          },
          now,
        );
      }
    }

    if (changes.summary) {
      const sum = changes.summary;
      const summaryId = sum.id ?? `sum_${job.jobId}`;
      mutateSummaryInTx(
        store,
        {
          id: summaryId,
          operationId: `job:${job.jobId}:sum:${summaryId}`,
          expectedRevision: result.expectedEntityVersions[`summary:${summaryId}`] ?? 0,
          jobId: job.jobId,
          patch: {
            sid: sum.sid,
            projectId: sum.projectId,
            range: sum.range,
            inputRevision: job.inputRevision,
            recipeVersion: job.recipeVersion,
            conclusions: sum.conclusions,
            remaining: sum.remaining,
            evidenceRefs: sum.evidenceRefs?.map(link),
            status: 'active',
          },
        },
        now,
      );
    }
  };

  // -------------------------------------------------------------------------
  // Replica bidirectional merge
  // -------------------------------------------------------------------------

  const mergeReplicatedEnvelope = (envelope: ReplicatedKnowledgeEnvelope) => {
    const store = getStore();
    const now = clock();

    if (envelope.kind === 'memory') {
      const incoming = envelope.record;
      const local = store.getMemory(incoming.id);
      const barriersToPersist = envelope.barriers ?? [];

      // Forgetting ALWAYS wins over concurrent or older edits
      if (incoming.status === 'forgotten') {
        const localForgottenRev = local?.forgottenRevision ?? 0;
        const incomingForgottenRev = incoming.forgottenRevision ?? incoming.revision;
        // If local was explicitly restored AFTER this forgottenRevision, keep local restoration
        if (local && local.status === 'active' && localForgottenRev >= incomingForgottenRev && local.revision > incomingForgottenRev) {
          return;
        }
        const purged: MemoryRecord = {
          ...incoming,
          body: '',
          conflictBranches: [],
          status: 'forgotten',
          forgottenRevision: Math.max(localForgottenRev, incomingForgottenRev),
          revision: Math.max(local?.revision ?? 0, incoming.revision),
        };
        const sourceSids = new Set<string>();
        store.transaction(() => {
          store.upsertMemory(purged);
          for (const b of barriersToPersist) {
            store.addForgottenBarrier(incoming.id, b, b.forgottenRevision, now);
            sourceSids.add(b.sid);
          }
          for (const s of local?.sources ?? []) {
            store.addForgottenBarrier(incoming.id, s, purged.forgottenRevision!, now);
            sourceSids.add(s.sid);
          }
        });
        updateRecallCache('memory', incoming.id, null);
        for (const sid of sourceSids) {
          void cancelJobsForSessionSources(sid);
        }
        return;
      }

      // If local is forgotten, incoming active record can ONLY override if it explicitly saw our forgottenRevision
      if (local && local.status === 'forgotten') {
        const localForgottenRev = local.forgottenRevision ?? local.revision;
        const sawForgotten = (incoming.forgottenRevision ?? 0) >= localForgottenRev && incoming.revision > localForgottenRev;
        if (!sawForgotten) return;
      }

      if (!local || incoming.revision > local.revision) {
        store.upsertMemory(incoming);
        updateRecallCache('memory', incoming.id, incoming.status === 'active' ? `${incoming.kind} ${incoming.body}` : null);
      }
      return;
    }

    if (envelope.kind === 'matter') {
      const incoming = envelope.record;
      const local = store.getMatter(incoming.id);
      if (!local) {
        store.upsertMatter(incoming);
        updateRecallCache('matter', incoming.id, `${incoming.title} ${incoming.progress} ${incoming.status}`);
        return;
      }
      if (incoming.revision >= local.revision) {
        const mergedLocked = incoming.revision > local.revision && incoming.lastOrigin === 'human'
          ? incoming.lockedFields : [...new Set([...local.lockedFields, ...incoming.lockedFields])];
        const mergedLinks = dedupeMatterLinks([...local.links, ...incoming.links]);
        const historyMap = new Map<string, MatterHistoryEvent>();
        for (const h of [...local.historyRefs, ...incoming.historyRefs]) historyMap.set(h.eventId, h);
        const merged: MatterRecord = {
          ...incoming,
          lockedFields: mergedLocked,
          links: mergedLinks,
          historyRefs: [...historyMap.values()].sort((a, b) => a.revision - b.revision),
        };
        store.upsertMatter(merged);
        updateRecallCache('matter', merged.id, `${merged.title} ${merged.progress} ${merged.status}`);
      }
      return;
    }

    if (envelope.kind === 'summary') {
      const incoming = envelope.record;
      const local = store.getSummary(incoming.id);
      if (!local || incoming.revision > local.revision || (incoming.status === 'invalidated' && local.status !== 'invalidated')) {
        store.upsertSummary(incoming);
        updateRecallCache(
          'summary',
          incoming.id,
          incoming.status === 'active' ? [...incoming.conclusions, ...incoming.remaining].join(' ') : null,
        );
      }
    }
  };

  const onReplicaUpdated = (scope: string, keys: readonly string[]) => {
    if (!scope.startsWith('swarm.knowledge.')) return;
    for (const key of keys) {
      const values = context.replica.get(scope, key);
      for (const raw of values) {
        const env = parseEnvelope(raw);
        if (env) mergeReplicatedEnvelope(env);
      }
    }
  };

  const hydrateFromReplica = () => {
    const store = getStore();
    for (const mem of store.listMemories()) {
      if (mem.status === 'active') updateRecallCache('memory', mem.id, `${mem.kind} ${mem.body}`);
    }
    for (const mat of store.listMatters()) {
      updateRecallCache('matter', mat.id, `${mat.title} ${mat.progress} ${mat.status}`);
    }
    for (const sum of store.listSummaries()) {
      if (sum.status === 'active') updateRecallCache('summary', sum.id, [...sum.conclusions, ...sum.remaining].join(' '));
    }
  };

  // -------------------------------------------------------------------------
  // Public KnowledgeServiceApi
  // -------------------------------------------------------------------------

  const api: KnowledgeServiceApi = {
    list: async (caller: Caller, filter: KnowledgeListFilter = {}): Promise<KnowledgeListResult> => {
      await ensureReady();
      if (!canAccessAccount(caller)) {
        return { items: [], partial: false, missingPartitions: [] };
      }
      const store = getStore();
      const types = new Set<KnowledgeEntityType>(filter.entityTypes ?? ['memory', 'matter', 'summary']);
      const items: KnowledgeIndexItem[] = [];
      const view = filter.timeline;
      const projects = new Set<string>();
      const agents = new Set<string>();
      const visible = (project: string, status: string, time: number, content: string, agent?: string) => {
        if (!view) return true;
        if (!canAccessProject(caller, project, 'read') || !canAccessAgent(caller, project, agent, 'read')) return false;
        if (view.query && (!canAccessProject(caller, project, 'search') || !canAccessAgent(caller, project, agent, 'search'))) return false;
        projects.add(project);
        if (agent) agents.add(agent);
        return time >= view.start && time < view.end && (!view.status || view.status === status)
          && (!view.query || content.toLowerCase().includes(view.query));
      };

      if (types.has('memory')) {
        for (const mem of store.listMemories()) {
          if (mem.status === 'forgotten' && (view?.graph || view?.status !== 'forgotten')) continue;
          if (!filter.includeInvalidated && mem.status === 'invalidated') continue;
          if (filter.scope && mem.scope !== filter.scope) continue;
          if (filter.sid && !mem.sources.some((s) => s.sid === filter.sid || s.catalogSid === filter.sid)) continue;
          if (!canAccessProject(caller, mem.scope, 'list')) continue;
          if (!canAccessAgent(caller, mem.scope, mem.agentKey, 'list')) continue;
          if (!visible(mem.scope, mem.status, mem.updatedAt, mem.status === 'forgotten' ? '' : mem.body, mem.agentKey)) continue;
          if (filter.projectId && mem.scope !== filter.projectId && !(view && mem.scope !== 'account' && mem.sources.some(s => s.catalogProjectId === filter.projectId))) continue;
          if (filter.agentKey && mem.agentKey !== filter.agentKey) continue;
          items.push({
            ...(view && mem.status !== 'forgotten' ? { preview: mem.body.slice(0, 280) } : {}),
            entityType: 'memory',
            id: mem.id,
            scope: mem.scope,
            ...(mem.agentKey ? { agentKey: mem.agentKey } : {}),
            kind: mem.kind,
            status: mem.status,
            revision: mem.revision,
            hasConflicts: mem.conflictBranches.length > 0,
            sources: mem.sources,
            updatedAt: mem.updatedAt,
          });
        }
      }

      if (types.has('matter') && !(view && filter.agentKey)) {
        for (const mat of store.listMatters()) {
          if (filter.sid && !mat.links.some((l) => (l.sid === filter.sid || l.catalogSid === filter.sid) && (!view || !l.invalidated))) continue;
          if (!canAccessProject(caller, mat.projectId, 'list')) continue;
          if (!visible(mat.projectId, mat.status, mat.updatedAt, view?.query ? `${mat.title}\n${mat.progress}` : '')) continue;
          if (filter.projectId && mat.projectId !== filter.projectId && !(view && mat.links.some(l => !l.invalidated && l.catalogProjectId === filter.projectId))) continue;
          items.push({
            ...(view ? { preview: mat.progress.slice(0, 280) } : {}),
            entityType: 'matter',
            id: mat.id,
            projectId: mat.projectId,
            title: mat.title,
            status: mat.status,
            revision: mat.revision,
            hasConflicts: mat.conflictBranches.length > 0,
            lockedFields: mat.lockedFields,
            links: mat.links,
            updatedAt: mat.updatedAt,
          });
        }
      }

      if (types.has('summary') && !(view && filter.agentKey)) {
        for (const sum of store.listSummaries()) {
          if (!filter.includeInvalidated && sum.status !== 'active') continue;
          if (filter.sid && sum.sid !== filter.sid && !sum.evidenceRefs.some(s => s.catalogSid === filter.sid)) continue;
          if (filter.jobId && sum.jobId !== filter.jobId) continue;
          if (!canAccessProject(caller, sum.projectId, 'list')) continue;
          if (!visible(sum.projectId, sum.status, sum.updatedAt, view?.query ? [...sum.conclusions, ...sum.remaining].join('\n') : '')) continue;
          if (filter.projectId && sum.projectId !== filter.projectId && !(view && sum.evidenceRefs.some(s => s.catalogProjectId === filter.projectId))) continue;
          items.push({
            ...(view ? { preview: sum.conclusions.join('\n'), remaining: sum.remaining } : {}),
            entityType: 'summary',
            id: sum.id,
            projectId: sum.projectId,
            sid: sum.sid,
            range: sum.range,
            status: sum.status,
            revision: sum.revision,
            evidenceRefs: sum.evidenceRefs,
            updatedAt: sum.updatedAt,
          });
        }
      }

      const missingPartitions = store.listMissingPartitions(filter.jobId);
      if (view) {
        items.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id) || a.entityType.localeCompare(b.entityType));
        return { items: items.slice(view.offset, view.offset + view.limit), total: items.length,
          projects: [...projects], agents: [...agents], partial: missingPartitions.length > 0, missingPartitions };
      }
      return {
        items,
        partial: missingPartitions.length > 0,
        missingPartitions,
      };
    },

    read: async (caller: Caller, target: { entityType: KnowledgeEntityType; id: string }) => {
      await ensureReady();
      if (!canAccessAccount(caller)) {
        return { ok: false, status: 403, code: 'forbidden', message: 'Account access denied' };
      }
      const store = getStore();

      if (target.entityType === 'memory') {
        const mem = store.getMemory(target.id);
        if (!mem) return { ok: false, status: 404, code: 'not_found', message: 'Memory not found' };
        if (!canAccessProject(caller, mem.scope, 'read') || !canAccessAgent(caller, mem.scope, mem.agentKey, 'read')) {
          return { ok: false, status: 403, code: 'forbidden', message: 'Memory access denied' };
        }
        if (mem.status === 'forgotten') {
          return { ok: false, status: 410, code: 'forgotten', message: 'Memory has been forgotten' };
        }
        return { ok: true, record: mem };
      }

      if (target.entityType === 'matter') {
        const mat = store.getMatter(target.id);
        if (!mat) return { ok: false, status: 404, code: 'not_found', message: 'Matter not found' };
        if (!canAccessProject(caller, mat.projectId, 'read')) {
          return { ok: false, status: 403, code: 'forbidden', message: 'Matter access denied' };
        }
        return { ok: true, record: mat };
      }

      const sum = store.getSummary(target.id);
      if (!sum) return { ok: false, status: 404, code: 'not_found', message: 'Summary not found' };
      if (!canAccessProject(caller, sum.projectId, 'read')) {
        return { ok: false, status: 403, code: 'forbidden', message: 'Summary access denied' };
      }
      return { ok: true, record: sum };
    },

    search: async (caller: Caller, query: KnowledgeSearchQuery): Promise<KnowledgeSearchResult> => {
      await ensureReady();
      if (!canAccessAccount(caller)) {
        return { hits: [], count: 0, partial: false, missingPartitions: [] };
      }
      const store = getStore();
      const needle = query.query.trim().toLowerCase();
      const limit = Math.max(1, Math.min(query.limit ?? 50, 200));
      const types = new Set<KnowledgeEntityType>(query.entityTypes ?? ['memory', 'matter', 'summary']);
      const hits: KnowledgeSearchHit[] = [];

      if (types.has('memory')) {
        for (const mem of store.listMemories()) {
          if (mem.status !== 'active') continue;
          if (query.scope && mem.scope !== query.scope) continue;
          if (query.projectId && mem.scope !== query.projectId) continue;
          if (query.agentKey && mem.agentKey !== query.agentKey) continue;
          // Permission check MUST happen BEFORE matching or counting so unauthorized hits never leak
          if (!canAccessProject(caller, mem.scope, 'search')) continue;
          if (!canAccessAgent(caller, mem.scope, mem.agentKey, 'search')) continue;
          const haystack = recallCache.get(`memory:${mem.id}`) ?? `${mem.kind} ${mem.body}`;
          if (!needle || haystack.toLowerCase().includes(needle)) {
            hits.push({
              entityType: 'memory',
              id: mem.id,
              scope: mem.scope,
              ...(mem.agentKey ? { agentKey: mem.agentKey } : {}),
              snippet: makeSnippet(mem.body, query.query),
              revision: mem.revision,
              evidenceRefs: mem.sources.map((s) => ({ sid: s.sid, messageId: s.messageId })),
            });
          }
        }
      }

      if (types.has('matter')) {
        for (const mat of store.listMatters()) {
          if (query.projectId && mat.projectId !== query.projectId) continue;
          if (!canAccessProject(caller, mat.projectId, 'search')) continue;
          const haystack = recallCache.get(`matter:${mat.id}`) ?? `${mat.title} ${mat.progress} ${mat.status}`;
          if (!needle || haystack.toLowerCase().includes(needle)) {
            hits.push({
              entityType: 'matter',
              id: mat.id,
              projectId: mat.projectId,
              title: mat.title,
              snippet: makeSnippet(`${mat.title}: ${mat.progress}`, query.query),
              revision: mat.revision,
              evidenceRefs: mat.links
                .filter((l) => !l.invalidated)
                .map((l) => ({ sid: l.sid, turnId: l.turnId })),
            });
          }
        }
      }

      if (types.has('summary')) {
        for (const sum of store.listSummaries()) {
          if (sum.status !== 'active') continue;
          if (query.projectId && sum.projectId !== query.projectId) continue;
          if (query.sid && sum.sid !== query.sid) continue;
          if (!canAccessProject(caller, sum.projectId, 'search')) continue;
          const joined = [...sum.conclusions, ...sum.remaining].join(' | ');
          const haystack = recallCache.get(`summary:${sum.id}`) ?? joined;
          if (!needle || haystack.toLowerCase().includes(needle)) {
            hits.push({
              entityType: 'summary',
              id: sum.id,
              projectId: sum.projectId,
              snippet: makeSnippet(joined, query.query),
              revision: sum.revision,
              evidenceRefs: sum.evidenceRefs.map((e) => ({
                sid: e.sid,
                turnId: e.turnId,
                ...(e.messageId ? { messageId: e.messageId } : {}),
              })),
            });
          }
        }
      }

      const missingPartitions = store.listMissingPartitions(query.jobId);
      const totalAuthorized = hits.length;
      return {
        hits: hits.slice(0, limit),
        count: totalAuthorized,
        partial: missingPartitions.length > 0,
        missingPartitions,
      };
    },

    mutate: async (caller: Caller, input: KnowledgeMutateInput): Promise<KnowledgeMutateOutcome> => {
      await ensureReady();
      const store = getStore();
      const now = clock();

      if (input.entityType === 'memory') {
        const existing = store.getMemory(input.id);
        if (existing && (!canAccessProject(caller, existing.scope, 'mutate') || !canAccessAgent(caller, existing.scope, existing.agentKey, 'mutate'))) {
          return { applied: false, rejectedReason: 'forbidden', revision: 0 };
        }
        const scope = asString(input.patch.scope) ?? asString(input.patch.projectId) ?? existing?.scope ?? 'account';
        const agentKey = asString(input.patch.agentKey) ?? existing?.agentKey;
        if (!canAccessProject(caller, scope, 'mutate') || !canAccessAgent(caller, scope, agentKey, 'mutate')) {
          return { applied: false, rejectedReason: 'forbidden', revision: 0 };
        }
        const outcome = store.transaction(() =>
          mutateMemoryInTx(store, caller.principal.instanceId, input, now),
        );
        await flushOutbox();
        return outcome;
      }

      if (input.entityType === 'matter') {
        const existing = store.getMatter(input.id);
        const projectId = asString(input.patch.projectId) ?? existing?.projectId ?? 'default';
        if ((existing && !canAccessProject(caller, existing.projectId, 'mutate')) || !canAccessProject(caller, projectId, 'mutate')) {
          return { applied: false, rejectedReason: 'forbidden', revision: 0 };
        }
        const outcome = store.transaction(() => mutateMatterInTx(store, caller, input, now));
        await flushOutbox();
        return outcome;
      }

      const existing = store.getSummary(input.id);
      const projectId = asString(input.patch.projectId) ?? existing?.projectId ?? 'default';
      if ((existing && !canAccessProject(caller, existing.projectId, 'mutate')) || !canAccessProject(caller, projectId, 'mutate')) {
        return { applied: false, rejectedReason: 'forbidden', revision: 0 };
      }
      const outcome = store.transaction(() => mutateSummaryInTx(store, input, now));
      await flushOutbox();
      return outcome;
    },

    forget: async (caller: Caller, input: ForgetMemoryInput): Promise<ForgetMemoryReport> => {
      await ensureReady();
      const store = getStore();
      const now = clock();
      const existing = store.getMemory(input.id);

      if (existing) {
        if (
          !canAccessProject(caller, existing.scope, 'mutate') ||
          !canAccessAgent(caller, existing.scope, existing.agentKey, 'mutate')
        ) {
          throw new Error('forbidden_forget');
        }
      } else if (!canAccessAccount(caller)) {
        throw new Error('forbidden_forget');
      }

      const conflictBranchesPurged = existing?.conflictBranches.length ?? 0;
      if (input.expectedRevision !== undefined && input.expectedRevision !== existing?.revision) throw new Error('stale_revision');
      const forgottenRevision = (existing?.revision ?? 0) + 1;
      const sourcesToBarrier = existing?.sources ?? [];
      const tombstone: MemoryRecord = {
        id: input.id,
        scope: existing?.scope ?? 'account',
        ...(existing?.agentKey ? { agentKey: existing.agentKey } : {}),
        kind: existing?.kind ?? 'tombstone',
        body: '',
        revision: forgottenRevision,
        sources: [],
        forgottenRevision,
        forgottenAt: now,
        conflictBranches: [],
        status: 'forgotten',
        updatedAt: now,
        updatedBy: caller.principal.instanceId,
        lastOrigin: 'human',
      };

      const sourceSids = new Set<string>();
      store.transaction(() => {
        store.upsertMemory(tombstone);
        for (const src of sourcesToBarrier) {
          store.addForgottenBarrier(input.id, src, forgottenRevision, now);
          sourceSids.add(src.sid);
        }
        enqueueMemorySync(store, tombstone, now);
      });

      // Immediately purge recall/search cache
      updateRecallCache('memory', input.id, null);

      // Cancel in-flight jobs referencing forgotten sources
      const cancelledJobIds: string[] = [];
      for (const sid of sourceSids) {
        const ids = await cancelJobsForSessionSources(sid);
        cancelledJobIds.push(...ids);
      }

      await flushOutbox();

      return {
        id: input.id,
        forgottenRevision,
        localPurged: true,
        conflictBranchesPurged,
        searchCachePurged: !recallCache.has(`memory:${input.id}`),
        cancelledJobIds,
        snapshotAndOfflineCleanup: {
          status: 'scheduled_policy_sweep',
          localIndexCleared: true,
          offlineDevicesPending: options.offlineDevicesCount ? options.offlineDevicesCount() : 0,
          backupSnapshotsPending: true,
        },
      };
    },

    restore: async (caller: Caller, input: RestoreMemoryInput) => {
      await ensureReady();
      const store = getStore();
      const now = clock();
      const existing = store.getMemory(input.id);

      if (!existing || existing.status !== 'forgotten') {
        return { ok: false, status: 409, code: 'not_forgotten', message: 'Memory is not in forgotten state' };
      }
      if (
        !canAccessProject(caller, existing.scope, 'mutate') ||
        !canAccessAgent(caller, existing.scope, existing.agentKey, 'mutate') ||
        !canAccessProject(caller, input.scope ?? existing.scope, 'mutate') ||
        !canAccessAgent(caller, input.scope ?? existing.scope, input.agentKey ?? existing.agentKey, 'mutate') ||
        (options.authPolicy?.canRestoreForgotten &&
          !options.authPolicy.canRestoreForgotten(caller.principal, input.id))
      ) {
        return { ok: false, status: 403, code: 'forbidden', message: 'Not authorized to restore memory' };
      }
      const currentForgottenRev = existing.forgottenRevision ?? existing.revision;
      if (input.expectedForgottenRevision !== currentForgottenRev) {
        return {
          ok: false,
          status: 409,
          code: 'forgotten_revision_mismatch',
          message: `Expected forgottenRevision ${currentForgottenRev}, received ${input.expectedForgottenRevision}`,
        };
      }

      const restored: MemoryRecord = {
        id: existing.id,
        scope: input.scope ?? existing.scope,
        ...(input.agentKey ?? existing.agentKey ? { agentKey: input.agentKey ?? existing.agentKey } : {}),
        kind: input.kind ?? existing.kind,
        body: input.body,
        revision: currentForgottenRev + 1,
        sources: dedupeSources(input.sources ?? []),
        forgottenRevision: currentForgottenRev,
        conflictBranches: [],
        status: 'active',
        updatedAt: now,
        updatedBy: caller.principal.instanceId,
        lastOrigin: 'human',
      };

      store.transaction(() => {
        store.upsertMemory(restored);
        enqueueMemorySync(store, restored, now);
      });
      await flushOutbox();

      return { ok: true, record: restored };
    },

    invalidateSession: async (input: SessionInvalidationInput) => {
      await ensureReady();
      const store = getStore();
      const now = clock();
      let invalidatedSummaries = 0;
      let updatedMemories = 0;
      let updatedMatters = 0;

      store.transaction(() => {
        // 1. Invalidate summaries tied to this session (and after reverted turn if specified)
        for (const sum of store.listSummaries()) {
          if (sum.sid !== input.sid || sum.status === 'invalidated') continue;
          if (
            !input.deleted &&
            !input.tightenedScope &&
            input.revertedAfterTurnOrder !== undefined &&
            sum.range.toOrder <= input.revertedAfterTurnOrder
          ) {
            continue;
          }
          const updated: SummaryRecord = {
            ...sum,
            status: 'invalidated',
            revision: sum.revision + 1,
            updatedAt: now,
          };
          store.upsertSummary(updated);
          enqueueSummarySync(store, updated, now);
          invalidatedSummaries += 1;
        }

        // 2. Remove invalidated session sources from memories; invalidate memory only if no valid sources remain
        for (const mem of store.listMemories()) {
          if (mem.status !== 'active') continue;
          if (!mem.sources.some((s) => s.sid === input.sid)) continue;
          const remaining = mem.sources.filter((s) => s.sid !== input.sid);
          const updated: MemoryRecord = {
            ...mem,
            sources: remaining,
            status: remaining.length === 0 ? 'invalidated' : 'active',
            revision: mem.revision + 1,
            updatedAt: now,
          };
          store.upsertMemory(updated);
          enqueueMemorySync(store, updated, now);
          updatedMemories += 1;
        }

        // 3. Mark affected links on matters as invalidated, preserving multi-source matters & unrelated projects
        for (const mat of store.listMatters()) {
          if (!mat.links.some((l) => l.sid === input.sid && !l.invalidated)) continue;
          const nextLinks = mat.links.map((l) =>
            l.sid === input.sid ? { ...l, invalidated: true } : l,
          );
          const nextRevision = mat.revision + 1;
          const historyEvent: MatterHistoryEvent = {
            eventId: `hev_${crypto.randomUUID()}`,
            revision: nextRevision,
            at: now,
            actor: context.network.self.instanceId,
            origin: 'auto',
            operationId: `inv:${input.sid}:${mat.id}:${now}`,
            changedFields: ['links'],
            note: input.deleted ? 'session_deleted' : input.tightenedScope ? 'scope_tightened' : 'session_reverted',
          };
          const updated: MatterRecord = {
            ...mat,
            links: nextLinks,
            revision: nextRevision,
            historyRefs: [...mat.historyRefs, historyEvent],
            updatedAt: now,
          };
          store.upsertMatter(updated);
          enqueueMatterSync(store, updated, now);
          updatedMatters += 1;
        }
      });

      const cancelled = await cancelJobsForSessionSources(input.sid);
      await flushOutbox();

      return {
        invalidatedSummaries,
        updatedMemories,
        updatedMatters,
        cancelledJobs: cancelled.length,
      };
    },
  };

  return {
    api,
    applyProposedChangesInTx,
    onReplicaUpdated,
    hydrateFromReplica,
  };
}
