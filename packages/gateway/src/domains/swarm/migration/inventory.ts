import crypto from 'node:crypto';
import type { LegacyMigrationEntry } from '../catalog/types.ts';
import type { Caller, Context } from '../contracts.ts';
import { computeDigest, type MigrationStore } from './store.ts';
import {
  ALL_INVENTORY_SCOPES,
  type EnrollMigrationInput,
  type EnrollMigrationReport,
  type InstanceBindingCandidate,
  type InstanceBindingVerification,
  type InventoryScope,
  type InventorySnapshot,
  type InventorySourceFailure,
  type LegacyInventorySource,
  type LegacyProjectInfo,
  type LegacySessionInfo,
  type MigrationCatalogPort,
  type MigrationMappingRecord,
} from './types.ts';

function sanitizeErrorReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? 'source_read_failed');
  return raw
    .replace(/https?:\/\/[^\s]+/gi, '[url-redacted]')
    .replace(/(?:Bearer\s+|sk-|yuri_client_|oc_client_)[^\s"']+/gi, '[secret-redacted]')
    .slice(0, 200);
}

function readScopeFromSource(
  source: LegacyInventorySource | undefined,
  scope: InventoryScope,
): Promise<readonly unknown[]> | readonly unknown[] | null {
  if (!source) return null;
  switch (scope) {
    case 'instances':
      return source.listInstances ? source.listInstances() : [];
    case 'tenants':
      return source.listTenants ? source.listTenants() : [];
    case 'sshHosts':
      return source.listSshHosts ? source.listSshHosts() : [];
    case 'pairings':
      return source.listPairings ? source.listPairings() : [];
    case 'projects':
      return source.listProjects ? source.listProjects() : [];
    case 'sessions':
      return source.listSessions ? source.listSessions() : [];
    case 'pendingTasks':
      return source.listPendingTasks ? source.listPendingTasks() : [];
    case 'pendingCommands':
      return source.listPendingCommands ? source.listPendingCommands() : [];
  }
}

export async function runReadOnlyInventory(input: {
  readonly store: MigrationStore;
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly runtimeVersion: string;
  readonly source?: LegacyInventorySource;
  readonly scopes?: readonly InventoryScope[];
  readonly now: () => number;
}): Promise<InventorySnapshot> {
  const { store, spaceId, sourceInstance, source, now } = input;
  const runtimeVersion = source?.runtimeVersion ?? input.runtimeVersion;
  const targetScopes: readonly InventoryScope[] =
    input.scopes && input.scopes.length > 0
      ? [...new Set(input.scopes.filter((s) => ALL_INVENTORY_SCOPES.includes(s)))]
      : ALL_INVENTORY_SCOPES;

  const prevSnapshot = store.loadInventorySnapshot(spaceId, sourceInstance);
  const failedMap = new Map<InventoryScope, InventorySourceFailure>();
  if (prevSnapshot) {
    for (const f of prevSnapshot.failedSources) {
      failedMap.set(f.scope, f);
    }
  }

  const ts = now();
  const prevProgress = store.getProgress(spaceId, sourceInstance, 'inventory');
  const nextGeneration = prevProgress.generation + 1;

  for (const scope of targetScopes) {
    if (!source) {
      failedMap.set(scope, {
        scope,
        reason: 'inventory_source_missing',
        failedAt: ts,
      });
      continue;
    }
    try {
      const result = await readScopeFromSource(source, scope);
      if (result === null) {
        failedMap.set(scope, {
          scope,
          reason: 'inventory_source_missing',
          failedAt: ts,
        });
        continue;
      }
      const items = Array.isArray(result) ? result : [];
      const scopeDigest = computeDigest({ scope, count: items.length, items });
      // Save only on success; a failing source never overwrites prior valid snapshot with empty.
      store.saveInventoryScope({
        spaceId,
        sourceInstance,
        scope,
        items,
        scopeDigest,
        updatedAt: ts,
      });
      failedMap.delete(scope);
    } catch (error) {
      failedMap.set(scope, {
        scope,
        reason: sanitizeErrorReason(error),
        failedAt: ts,
      });
    }
  }

  const { counts, digests } = store.loadInventoryScopeCounts(spaceId, sourceInstance);
  const failedSources = [...failedMap.values()].sort((a, b) => a.scope.localeCompare(b.scope));
  const complete = failedSources.length === 0;
  const digest = computeDigest({
    spaceId,
    sourceInstance,
    runtimeVersion,
    counts,
    digests,
  });

  store.saveInventoryMeta({
    spaceId,
    sourceInstance,
    runtimeVersion,
    digest,
    failedSources,
    capturedAt: ts,
  });

  store.saveProgress({
    spaceId,
    sourceInstance,
    step: 'inventory',
    status: complete ? 'completed' : 'partial',
    cursor: complete ? null : failedSources.map((f) => f.scope).join(','),
    generation: nextGeneration,
    digest,
    summary: {
      countsByScope: counts,
      failedScopes: failedSources.map((f) => f.scope),
    },
    ...(complete ? {} : { error: `Failed inventory scopes: ${failedSources.map((f) => f.scope).join(', ')}` }),
    updatedAt: ts,
  });

  return {
    spaceId,
    sourceInstance,
    runtimeVersion,
    digest,
    countsByScope: counts,
    failedSources,
    complete,
    capturedAt: ts,
  };
}

function normalizeWorkspacePath(raw: string | undefined): string {
  if (!raw) return '';
  const cleaned = raw.trim().split('\\').join('/');
  return cleaned.length > 1 ? cleaned.replace(/\/+$/, '') : cleaned;
}

function canonicalTargetId(
  spaceId: string,
  kind: 'project' | 'session',
  parts: readonly string[],
): string {
  const hash = crypto.createHash('sha256').update(JSON.stringify([spaceId, kind, ...parts])).digest('hex').slice(0, 20);
  return kind === 'project' ? `prj_${hash}` : `sid_${hash}`;
}

async function defaultVerifyBinding(input: {
  readonly context: Context;
  readonly localGatewayId: string;
  readonly localDeviceName?: string;
  readonly candidate: InstanceBindingCandidate;
  readonly listVerifiedDevices?: () => Promise<
    readonly { readonly deviceId: string; readonly name?: string; readonly instanceId?: string; readonly online?: boolean; readonly pending?: boolean }[]
  >;
  readonly now: () => number;
}): Promise<InstanceBindingVerification> {
  const { context, localGatewayId, localDeviceName, candidate, listVerifiedDevices, now } = input;
  const self = context.network.self;

  // 1) Matches local verified Tandem self: requires exact gateway match AND no conflicting deviceId
  // Never trust candidate.legacyHostId === 'self' alone without verified gateway/device binding!
  const hasConflictingDevice = Boolean(candidate.deviceId) && candidate.deviceId !== self.deviceId;
  const matchesSelfGateway =
    Boolean(candidate.gatewayId) &&
    (candidate.gatewayId === localGatewayId || candidate.gatewayId === self.instanceId);
  if (!hasConflictingDevice && matchesSelfGateway) {
    return {
      verified: true,
      deviceId: self.deviceId,
      gatewayId: localGatewayId,
      runtimeId: candidate.runtimeId ?? 'default',
      deviceName: localDeviceName,
    };
  }

  // 2) Matches an active, non-expired Tandem service offer (must bind BOTH deviceId and instanceId/gatewayId)
  const wallNow = now();
  const servicesToCheck = ['catalog', 'session', 'workspace', 'folio'];
  for (const svc of servicesToCheck) {
    const offers = context.network.list(svc);
    for (const offer of offers) {
      if (offer.expiresAt <= wallNow) continue;
      const offerGw = typeof offer.metadata?.gatewayId === 'string' ? offer.metadata.gatewayId : offer.instanceId;
      const deviceOk = Boolean(candidate.deviceId) && offer.deviceId === candidate.deviceId;
      const gatewayOk =
        Boolean(candidate.gatewayId) && (offerGw === candidate.gatewayId || offer.instanceId === candidate.gatewayId);
      if (deviceOk && gatewayOk) {
        return {
          verified: true,
          deviceId: offer.deviceId,
          gatewayId: offerGw,
          runtimeId: candidate.runtimeId ?? 'default',
          deviceName: typeof offer.metadata?.deviceName === 'string' ? offer.metadata.deviceName : undefined,
        };
      }
    }
  }

  // 3) Matches verified non-pending device directory if supplied (strictly requires deviceId + matching instanceId)
  if (listVerifiedDevices && candidate.deviceId && candidate.gatewayId) {
    const devices = await listVerifiedDevices();
    const matched = devices.find(
      (d) => !d.pending && d.deviceId === candidate.deviceId && d.instanceId === candidate.gatewayId,
    );
    if (matched) {
      return {
        verified: true,
        deviceId: matched.deviceId,
        gatewayId: candidate.gatewayId,
        runtimeId: candidate.runtimeId ?? 'default',
        deviceName: matched.name,
      };
    }
  }

  // Never guess by path or inherit legacy grants on mismatch!
  return {
    verified: false,
    reason: 'instance_binding_mismatch',
  };
}

function buildEntriesFromInventory(
  store: MigrationStore,
  spaceId: string,
  sourceInstance: string,
): readonly LegacyMigrationEntry[] {
  const projects = store.loadInventoryScopeItems<LegacyProjectInfo>(spaceId, sourceInstance, 'projects');
  const sessions = store.loadInventoryScopeItems<LegacySessionInfo>(spaceId, sourceInstance, 'sessions');

  const projectEntries: LegacyMigrationEntry[] = projects.map((p) => ({
    legacyHubId: p.legacyHubId,
    legacyHostId: p.legacyHostId,
    legacyResourceId: p.legacyProjectId,
    resourceKind: 'project',
    gatewayId: p.gatewayId,
    deviceId: p.deviceId,
    deviceName: p.deviceName,
    runtimeId: p.runtimeId,
    nativeWorkspaceId: p.nativeWorkspaceId,
    localDirectory: p.localDirectory,
    projectName: p.name,
  }));

  const sessionEntries: LegacyMigrationEntry[] = sessions.map((s) => ({
    legacyHubId: s.legacyHubId,
    legacyHostId: s.legacyHostId,
    legacyResourceId: s.legacySessionId,
    resourceKind: 'session',
    gatewayId: s.gatewayId,
    deviceId: s.deviceId,
    deviceName: s.deviceName,
    runtimeId: s.runtimeId,
    nativeWorkspaceId: s.nativeWorkspaceId,
    nativeSessionId: s.nativeSessionId ?? s.legacySessionId,
    localDirectory: s.localDirectory,
    title: s.title,
    parentNativeSessionId: s.parentNativeSessionId,
    archivedAt: s.archivedAt,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    activityUpdatedAt: s.activityUpdatedAt,
    pinnedAt: s.pinnedAt,
    readWatermark: s.readWatermark,
    contentRevision: s.contentRevision,
  }));

  return [...projectEntries, ...sessionEntries];
}

export async function runEnrollment(input: {
  readonly context: Context;
  readonly store: MigrationStore;
  readonly spaceId: string;
  readonly sourceInstance: string;
  readonly localGatewayId: string;
  readonly localDeviceName?: string;
  readonly catalog?: MigrationCatalogPort;
  readonly verifyInstanceBinding?: (
    candidate: InstanceBindingCandidate,
  ) => Promise<InstanceBindingVerification> | InstanceBindingVerification;
  readonly listVerifiedDevices?: () => Promise<
    readonly { readonly deviceId: string; readonly name?: string; readonly instanceId?: string; readonly online?: boolean; readonly pending?: boolean }[]
  >;
  readonly enrollInput?: EnrollMigrationInput;
  readonly now: () => number;
}): Promise<EnrollMigrationReport> {
  const {
    context,
    store,
    spaceId,
    sourceInstance,
    localGatewayId,
    localDeviceName,
    catalog,
    verifyInstanceBinding,
    listVerifiedDevices,
    enrollInput,
    now,
  } = input;

  const ts = now();
  const prevProgress = store.getProgress(spaceId, sourceInstance, 'enroll');
  const generation = prevProgress.generation + 1;

  const rawEntries =
    enrollInput?.entries && enrollInput.entries.length > 0
      ? enrollInput.entries
      : buildEntriesFromInventory(store, spaceId, sourceInstance);

  const catalogEntries: LegacyMigrationEntry[] = [];
  const mappings: MigrationMappingRecord[] = [];
  const seenCanonicalKeys = new Set<string>();

  let verifiedCount = 0;
  let deduplicatedCount = 0;
  let frozenCount = 0;
  let rejectedCount = 0;

  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry = rawEntries[i]!;
    if (!entry.legacyHubId || !entry.legacyHostId || !entry.legacyResourceId) {
      rejectedCount += 1;
      continue;
    }

    const candidate: InstanceBindingCandidate = {
      legacyHubId: entry.legacyHubId,
      legacyHostId: entry.legacyHostId,
      legacyResourceId: entry.legacyResourceId,
      resourceKind: entry.resourceKind,
      gatewayId: entry.gatewayId,
      deviceId: entry.deviceId,
      runtimeId: entry.runtimeId,
      localDirectory: entry.localDirectory,
    };

    const verification = verifyInstanceBinding
      ? await verifyInstanceBinding(candidate)
      : await defaultVerifyBinding({
          context,
          localGatewayId,
          localDeviceName,
          candidate,
          listVerifiedDevices,
          now,
        });

    const normalizedDir = normalizeWorkspacePath(entry.localDirectory);
    const runtimeId = verification.runtimeId ?? entry.runtimeId ?? 'default';

    if (!verification.verified || !verification.deviceId || !verification.gatewayId) {
      frozenCount += 1;
      const reason = verification.reason ?? 'instance_binding_mismatch';
      const mapping: MigrationMappingRecord = {
        spaceId,
        sourceInstance,
        legacyHubId: entry.legacyHubId,
        legacyHostId: entry.legacyHostId,
        legacyResourceId: entry.legacyResourceId,
        resourceKind: entry.resourceKind,
        status: 'frozen',
        workspaceRef: normalizedDir || undefined,
        inheritedGrants: false,
        reason,
        generation,
        updatedAt: ts,
      };
      store.upsertMapping(mapping);
      mappings.push(mapping);

      // Forward to catalog explicitly unverified so catalog stores read-only isolated record without grants
      catalogEntries.push({
        ...entry,
        verified: false,
        metadata: { ...(entry.metadata ?? {}), frozenReason: reason },
      });
      continue;
    }

    const verifiedDeviceId = verification.deviceId;
    const verifiedGatewayId = verification.gatewayId;
    const workspaceKey = normalizedDir || entry.nativeWorkspaceId || entry.legacyResourceId;
    const nativeSessionId = entry.nativeSessionId || entry.legacyResourceId;
    const canonicalParts =
      entry.resourceKind === 'project'
        ? [verifiedDeviceId, verifiedGatewayId, runtimeId, workspaceKey]
        : [verifiedDeviceId, verifiedGatewayId, runtimeId, entry.nativeWorkspaceId || workspaceKey, nativeSessionId];

    const canonicalKey = JSON.stringify([entry.resourceKind, ...canonicalParts]);
    if (seenCanonicalKeys.has(canonicalKey)) {
      deduplicatedCount += 1;
    } else {
      seenCanonicalKeys.add(canonicalKey);
    }

    const targetResourceId = canonicalTargetId(spaceId, entry.resourceKind, canonicalParts);
    const mapping: MigrationMappingRecord = {
      spaceId,
      sourceInstance,
      legacyHubId: entry.legacyHubId,
      legacyHostId: entry.legacyHostId,
      legacyResourceId: entry.legacyResourceId,
      resourceKind: entry.resourceKind,
      status: 'verified',
      verifiedDeviceId,
      verifiedGatewayId,
      verifiedRuntimeId: runtimeId,
      targetResourceId,
      workspaceRef: workspaceKey,
      inheritedGrants: false,
      generation,
      updatedAt: ts,
    };
    store.upsertMapping(mapping);
    mappings.push(mapping);
    verifiedCount += 1;

    catalogEntries.push({
      ...entry,
      verified: true,
      deviceId: verifiedDeviceId,
      gatewayId: verifiedGatewayId,
      runtimeId,
      deviceName: verification.deviceName ?? entry.deviceName,
      localDirectory: normalizedDir || entry.localDirectory,
    });
  }

  // Reuse catalog's real legacy migration route as local owner
  let catalogMigrated: number | undefined;
  if (catalog && catalogEntries.length > 0) {
    const owner: Caller = { principal: context.network.self, signal: new AbortController().signal };
    const migRes = await catalog.handle(
      new Request('http://yuri.internal/api/yuri/swarm/catalog/migrate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entries: catalogEntries }),
      }),
      owner,
    );
    if (!migRes.ok) {
      const detail = await migRes.text().catch(() => '');
      throw new Error(`Catalog legacy migration failed (${migRes.status}): ${detail.slice(0, 120)}`);
    }
    const payload = (await migRes.json().catch(() => ({}))) as {
      data?: { migrated?: number; deduplicated?: number };
    };
    if (typeof payload.data?.migrated === 'number') {
      catalogMigrated = payload.data.migrated;
    }
  }

  const allPersisted = store.listMappings(spaceId, { sourceInstance });
  const hasFrozen = allPersisted.some((m) => m.status === 'frozen');
  const status = rejectedCount > 0 || hasFrozen ? 'partial' : 'completed';

  store.saveProgress({
    spaceId,
    sourceInstance,
    step: 'enroll',
    status,
    cursor: hasFrozen ? `frozen:${frozenCount}` : null,
    generation,
    digest: computeDigest({
      verifiedCount,
      deduplicatedCount,
      frozenCount,
      rejectedCount,
      keys: allPersisted.map((m) => `${m.legacyHubId}:${m.legacyHostId}:${m.legacyResourceId}:${m.status}`),
    }),
    summary: {
      verifiedCount,
      deduplicatedCount,
      frozenCount,
      rejectedCount,
      ...(catalogMigrated !== undefined ? { catalogMigrated } : {}),
    },
    ...(hasFrozen ? { error: `${frozenCount} mapping(s) frozen due to instance binding mismatch` } : {}),
    updatedAt: ts,
  });

  return {
    spaceId,
    sourceInstance,
    generation,
    verifiedCount,
    deduplicatedCount,
    frozenCount,
    rejectedCount,
    ...(catalogMigrated !== undefined ? { catalogMigrated } : {}),
    mappings,
    completedAt: ts,
  };
}
