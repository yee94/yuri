import crypto from 'node:crypto';
import path from 'node:path';
import { trimTrailingSlashes } from '../../../core/values.ts';
import type { Replica } from '../contracts.ts';
import { forkSourceID, isVisibleSession } from '../../sessions/session-index.ts';
import type { CatalogStore } from './store.ts';
import { compareVectors } from './policy.ts';
import type {
  CatalogChangeNotification,
  CatalogLocationRow,
  CatalogProjectRow,
  CatalogSessionRow,
  CatalogSourceEvent,
  InstanceRef,
  LocalProjectInput,
  LocalSessionSource,
  RawUpstreamSession,
  VectorClock,
} from './types.ts';

function sanitizeWorkspaceRef(rawRef: string): string {
  // Never leak local filesystem absolute paths across Replica sync!
  const hash = crypto.createHash('sha256').update(rawRef).digest('hex').slice(0, 16);
  return `wsref_${hash}`;
}

export interface ReplicatedSessionPayload {
  readonly kind: 'session';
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
  readonly archivedAt: number;
  readonly partitionScope: string;
  readonly replicaRefs: readonly string[];
  readonly deletedAt?: number;
}

export interface ReplicatedProjectPayload {
  readonly kind: 'project';
  readonly projectId: string;
  readonly name: string;
  readonly iconRef?: string;
  readonly color?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archivedAt: number;
  readonly revision: number;
  readonly locations: ReadonlyArray<{
    readonly locationId: string;
    readonly instance: InstanceRef;
    readonly sourceDeviceName?: string;
    readonly workspaceRef: string;
    readonly checkoutRef?: string;
    readonly label?: string;
  }>;
}

export interface ReplicatedOrgPayload {
  readonly kind: 'org';
  readonly collectionId: string;
  readonly resourceId: string;
  readonly field: string;
  readonly value: unknown;
  readonly revision: number;
  readonly opId: string;
  readonly updatedAt: number;
}

function buildReplicatedProjectPayload(project: CatalogProjectRow): ReplicatedProjectPayload {
  return {
    kind: 'project',
    projectId: project.projectId,
    name: project.name,
    ...(project.iconRef ? { iconRef: project.iconRef } : {}),
    ...(project.color ? { color: project.color } : {}),
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    archivedAt: project.archivedAt,
    revision: project.revision,
    locations: project.locations.map((loc: CatalogLocationRow) => ({
      locationId: loc.locationId,
      instance: loc.instance,
      ...(loc.sourceDeviceName ? { sourceDeviceName: loc.sourceDeviceName } : {}),
      workspaceRef: sanitizeWorkspaceRef(loc.workspaceRef),
      ...(loc.checkoutRef ? { checkoutRef: loc.checkoutRef } : {}),
      ...(loc.label ? { label: loc.label } : {}),
    })),
  };
}

function buildReplicatedSessionPayload(session: CatalogSessionRow, deletedAt?: number): ReplicatedSessionPayload {
  // Whitelist ONLY lightweight catalog fields — strictly 0 bytes of transcript, tools, prompts, attachments, or local paths
  return {
    kind: 'session',
    sid: session.sid,
    projectId: session.projectId,
    locationId: session.locationId,
    ...(session.parentSid ? { parentSid: session.parentSid } : {}),
    ...(session.forkSourceSid ? { forkSourceSid: session.forkSourceSid } : {}),
    title: session.title,
    ...(session.sourceDeviceName ? { sourceDeviceName: session.sourceDeviceName } : {}),
    writer: session.writer,
    contentRevision: session.contentRevision,
    ...(session.lastSettledTurn ? { lastSettledTurn: session.lastSettledTurn } : {}),
    activityUpdatedAt: session.activityUpdatedAt,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    archivedAt: session.archivedAt,
    partitionScope: session.partitionScope,
    replicaRefs: session.replicaRefs,
    ...(deletedAt ? { deletedAt } : {}),
  };
}

function projectPublishFingerprint(project: CatalogProjectRow): string {
  return crypto.createHash('sha256').update(JSON.stringify(buildReplicatedProjectPayload(project))).digest('hex');
}

function sessionPublishFingerprint(session: CatalogSessionRow, deletedAt?: number): string {
  return crypto.createHash('sha256').update(JSON.stringify(buildReplicatedSessionPayload(session, deletedAt))).digest('hex');
}

export function createReplicaBridge(input: {
  readonly replica: Replica;
  readonly store: CatalogStore;
  readonly spaceId: string;
  readonly onChange: (notification: CatalogChangeNotification, remote?: boolean) => void;
}) {
  const { replica, store, spaceId, onChange } = input;
  const projectScope = `catalog:${spaceId}:projects`;
  const orgScope = `catalog:${spaceId}:org`;
  let applyingRemote = false;
  const pendingLocalEchoes = new Map<string, string[]>();
  const pendingNotifications: Array<{ readonly scope: string; readonly keys: readonly string[] }> = [];

  const notifyScope = (scope: string, keys: readonly string[]): void => {
    const vector = replica.vector(scope);
    store.updatePartitionVector(scope, vector);
    onChange({
      scope,
      revision: store.getCatalogRevision(),
      keys,
      vector,
    });
  };

  const writeLocalReplica = async (scope: string, key: string, serialized: string): Promise<void> => {
    const echoKey = `${scope}\0${key}`;
    let bucket = pendingLocalEchoes.get(echoKey);
    if (!bucket) {
      bucket = [];
      pendingLocalEchoes.set(echoKey, bucket);
    }
    bucket.push(serialized);
    try {
      await replica.write(scope, [{ key, value: serialized }]);
    } finally {
      const current = pendingLocalEchoes.get(echoKey);
      if (current) {
        const idx = current.indexOf(serialized);
        if (idx >= 0) current.splice(idx, 1);
        if (current.length === 0) pendingLocalEchoes.delete(echoKey);
      }
    }
  };

  const consumePureLocalEcho = (scope: string, key: string): boolean => {
    const echoKey = `${scope}\0${key}`;
    const bucket = pendingLocalEchoes.get(echoKey);
    if (!bucket || bucket.length === 0) return false;
    const heads = replica.get(scope, key);
    if (heads.length !== 1 || heads[0] === null) return false;
    const idx = bucket.indexOf(heads[0]!);
    if (idx < 0) return false;
    bucket.splice(idx, 1);
    if (bucket.length === 0) pendingLocalEchoes.delete(echoKey);
    return true;
  };

  const publishProject = async (project: CatalogProjectRow): Promise<void> => {
    const payload = buildReplicatedProjectPayload(project);
    const key = `project/${project.projectId}`;
    const serialized = JSON.stringify(payload);
    await writeLocalReplica(projectScope, key, serialized);
    store.markPublished('project', project.projectId, crypto.createHash('sha256').update(serialized).digest('hex'));
    notifyScope(projectScope, [key]);
  };

  const publishSession = async (session: CatalogSessionRow, deletedAt?: number): Promise<void> => {
    const payload = buildReplicatedSessionPayload(session, deletedAt);
    const key = `session/${session.sid}`;
    const serialized = JSON.stringify(payload);
    await writeLocalReplica(session.partitionScope, key, serialized);
    store.markPublished('session', session.sid, crypto.createHash('sha256').update(serialized).digest('hex'));
    notifyScope(session.partitionScope, [key]);
  };

  const publishOrgField = async (org: ReplicatedOrgPayload): Promise<void> => {
    const key = `org/${org.collectionId}/${org.resourceId}/${org.field}`;
    const serialized = JSON.stringify(org);
    await writeLocalReplica(orgScope, key, serialized);
    notifyScope(orgScope, [key]);
  };

  const applyKeyFromReplica = (scope: string, key: string): boolean => {
    const values = replica.get(scope, key);
    if (!values || values.length === 0) return false;

    const projectHeads: ReplicatedProjectPayload[] = [];
    const sessionHeads: ReplicatedSessionPayload[] = [];
    const orgHeads: ReplicatedOrgPayload[] = [];
    const deletedSessionIds = new Set<string>();
    let hasNullSessionTombstone = false;

    for (const raw of values) {
      if (raw === null) {
        if (key.startsWith('session/')) {
          hasNullSessionTombstone = true;
          deletedSessionIds.add(key.slice('session/'.length));
        }
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object') continue;
      const obj = parsed as Record<string, unknown>;
      if (obj.kind === 'project') {
        projectHeads.push(obj as unknown as ReplicatedProjectPayload);
      } else if (obj.kind === 'session') {
        const s = obj as unknown as ReplicatedSessionPayload;
        if (typeof s.deletedAt === 'number' && s.deletedAt > 0) {
          deletedSessionIds.add(s.sid);
        } else {
          sessionHeads.push(s);
        }
      } else if (obj.kind === 'org') {
        orgHeads.push(obj as unknown as ReplicatedOrgPayload);
      }
    }

    let appliedAny = false;

    if (projectHeads.length > 0) {
      // Deterministic ordering: higher revision -> higher updatedAt -> name tie-breaker wins metadata
      const ordered = [...projectHeads].sort(
        (a, b) =>
          (a.revision ?? 0) - (b.revision ?? 0) ||
          (a.updatedAt ?? 0) - (b.updatedAt ?? 0) ||
          (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
      );
      const winner = ordered[ordered.length - 1]!;
      let minCreatedAt = Number.POSITIVE_INFINITY;
      let maxUpdatedAt = 0;
      const mergedLocations = new Map<string, ReplicatedProjectPayload['locations'][number]>();
      for (const head of ordered) {
        if (typeof head.createdAt === 'number' && head.createdAt > 0 && head.createdAt < minCreatedAt) {
          minCreatedAt = head.createdAt;
        }
        if (typeof head.updatedAt === 'number' && head.updatedAt > maxUpdatedAt) {
          maxUpdatedAt = head.updatedAt;
        }
        for (const loc of head.locations ?? []) {
          const prev = mergedLocations.get(loc.locationId);
          mergedLocations.set(loc.locationId, {
            locationId: loc.locationId,
            instance: loc.instance,
            ...(loc.sourceDeviceName ?? prev?.sourceDeviceName
              ? { sourceDeviceName: loc.sourceDeviceName ?? prev?.sourceDeviceName }
              : {}),
            workspaceRef: loc.workspaceRef || prev?.workspaceRef || '',
            ...(loc.checkoutRef ?? prev?.checkoutRef ? { checkoutRef: loc.checkoutRef ?? prev?.checkoutRef } : {}),
            ...(loc.label ?? prev?.label ? { label: loc.label ?? prev?.label } : {}),
          });
        }
      }
      const createdAt = Number.isFinite(minCreatedAt) ? minCreatedAt : winner.createdAt;
      const updatedAt = maxUpdatedAt > 0 ? maxUpdatedAt : winner.updatedAt;
      for (const loc of mergedLocations.values()) {
        const reg = store.registerProjectAndLocation({
          projectId: winner.projectId,
          locationId: loc.locationId,
          name: winner.name,
          iconRef: winner.iconRef,
          color: winner.color,
          instance: loc.instance,
          sourceDeviceName: loc.sourceDeviceName,
          workspaceRef: loc.workspaceRef,
          checkoutRef: loc.checkoutRef,
          label: loc.label,
          createdAt,
          updatedAt,
          archivedAt: winner.archivedAt,
          revision: winner.revision,
          fromReplica: true,
        });
        if (reg.changed) appliedAny = true;
      }
    }

    // Tombstone dominance: any delete head for a session suppresses concurrent live heads for that sid
    for (const sid of deletedSessionIds) {
      const del = store.deleteSession(sid);
      if (del.changed) appliedAny = true;
    }

    if (sessionHeads.length > 0 && !hasNullSessionTombstone) {
      const orderedSessions = [...sessionHeads].sort(
        (a, b) =>
          (b.writer?.epoch ?? 0) - (a.writer?.epoch ?? 0) ||
          (b.contentRevision ?? 0) - (a.contentRevision ?? 0) ||
          Number(Boolean(b.lastSettledTurn)) - Number(Boolean(a.lastSettledTurn)) ||
          (b.updatedAt ?? 0) - (a.updatedAt ?? 0) ||
          (b.activityUpdatedAt ?? 0) - (a.activityUpdatedAt ?? 0),
      );
      const appliedSids = new Set<string>();
      for (const s of orderedSessions) {
        if (deletedSessionIds.has(s.sid) || appliedSids.has(s.sid)) continue;
        const res = store.upsertSessionLink({
          sid: s.sid,
          projectId: s.projectId,
          locationId: s.locationId,
          parentSid: s.parentSid,
          forkSourceSid: s.forkSourceSid,
          title: s.title,
          sourceDeviceName: s.sourceDeviceName,
          writer: s.writer,
          contentRevision: s.contentRevision,
          lastSettledTurn: s.lastSettledTurn,
          activityUpdatedAt: s.activityUpdatedAt,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          archivedAt: s.archivedAt,
          partitionScope: s.partitionScope || scope,
          replicaRefs: s.replicaRefs,
          enforceWriterMonotonicity: true,
        });
        if (res.accepted) {
          appliedSids.add(s.sid);
          if (res.changed) appliedAny = true;
        }
      }
    }

    for (const o of orgHeads) {
      const res = store.mergeOrgField({
        collectionId: o.collectionId,
        resourceId: o.resourceId,
        field: o.field,
        value: o.value,
        revision: o.revision,
        opId: o.opId,
        updatedAt: o.updatedAt,
      });
      if (res.changed) appliedAny = true;
    }

    return appliedAny;
  };

  const unsubscribe = replica.subscribe((scope, keys) => {
    if (!scope.startsWith(`catalog:${spaceId}:`) || scope === `catalog:${spaceId}:body`) return;
    pendingNotifications.push({ scope, keys: [...keys] });
    if (applyingRemote) return;
    applyingRemote = true;
    try {
      while (pendingNotifications.length > 0) {
        const next = pendingNotifications.shift()!;
        const changedKeys: string[] = [];
        let sawNonEcho = false;
        for (const key of next.keys) {
          if (consumePureLocalEcho(next.scope, key)) continue;
          sawNonEcho = true;
          if (applyKeyFromReplica(next.scope, key)) {
            changedKeys.push(key);
          }
        }
        if (!sawNonEcho) continue;
        const vector = replica.vector(next.scope);
        const vectorChanged = store.updatePartitionVector(next.scope, vector);
        if (changedKeys.length > 0 || vectorChanged) {
          onChange({
            scope: next.scope,
            revision: store.getCatalogRevision(),
            keys: changedKeys,
            vector,
          }, true);
        }
      }
    } finally {
      applyingRemote = false;
    }
  });

  const hydrateScope = (scope: string): VectorClock => {
    let sawEntry = false;
    for (const [key] of replica.scan(scope, '')) {
      sawEntry = true;
      applyKeyFromReplica(scope, key);
    }
    const vec = replica.vector(scope);
    if (sawEntry || Object.keys(vec).length > 0 || store.getPartitionCoverage().scopes.includes(scope)) {
      store.updatePartitionVector(scope, vec);
    }
    return vec;
  };

  const discoverCatalogScopes = (): string[] => {
    const prefix = `catalog:${spaceId}:`;
    const found = new Set<string>([projectScope, orgScope, ...store.getPartitionCoverage().scopes]);
    if (replica.scopes) {
      for (const sc of replica.scopes()) {
        if (typeof sc === 'string' && sc.startsWith(prefix) && sc !== `${prefix}body`) {
          found.add(sc);
        }
      }
    }
    const rank = (sc: string): [number, number, string] => {
      if (sc === projectScope) return [0, 0, sc];
      const match = /:sessions:(\d+)$/.exec(sc);
      if (match) return [1, Number(match[1]), sc];
      if (sc === orgScope) return [2, 0, sc];
      return [3, 0, sc];
    };
    return [...found].sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      return ra[0] - rb[0] || ra[1] - rb[1] || (ra[2] < rb[2] ? -1 : ra[2] > rb[2] ? 1 : 0);
    });
  };

  const reconcile = () => {
    const { coverage } = store.getPartitionCoverage();
    let lostCoverage = false;
    for (const scope of discoverCatalogScopes()) {
      const order = compareVectors(replica.vector(scope), coverage[scope] ?? {});
      if (order === 'equal') continue;
      if (order !== 'dominates') lostCoverage = true;
      hydrateScope(scope);
    }
    if (!lostCoverage) return;
    for (const published of store.listPublishedEntities()) {
      const scope = published.kind === 'project' ? projectScope : store.getSession(published.entityId, true)?.partitionScope;
      if (!scope || replica.get(scope, `${published.kind}/${published.entityId}`).length === 0) {
        store.clearPublished(published.kind, published.entityId);
      }
    }
  };

  return {
    reconcile,
    publishProject,
    publishSession,
    publishOrgField,
    hydrateScope,
    close: unsubscribe,
  };
}

export type ReplicaBridge = ReturnType<typeof createReplicaBridge>;

function normalizeDir(value: string | undefined): string {
  if (!value) return '';
  const cleaned = value.trim().split('\\').join('/');
  return trimTrailingSlashes(cleaned) || '/';
}

function isNonLocalDirectory(dir: string | undefined): boolean {
  if (!dir) return true;
  const trimmed = dir.trim();
  return !trimmed || trimmed.startsWith('yuri-remote-location:');
}

function isNonLocalProject(proj: LocalProjectInput): boolean {
  const rec = proj as unknown as Record<string, unknown>;
  if (typeof rec.hostId === 'string' && rec.hostId.trim().length > 0) return true;
  if (isNonLocalDirectory(proj.path)) return true;
  return false;
}

function isNonLocalSession(raw: RawUpstreamSession, dir: string): boolean {
  if (isNonLocalDirectory(dir)) return true;
  const meta = raw.metadata;
  if (meta && typeof meta === 'object') {
    const yuri = (meta as Record<string, unknown>).yuri;
    if (yuri && typeof yuri === 'object') {
      const yuriRec = yuri as Record<string, unknown>;
      if (yuriRec.syncReplica === true || yuriRec.remoteHostId) return true;
    }
  }
  return false;
}

export async function flushUnpublishedLocalEntities(input: {
  readonly isClosed?: () => boolean;
  readonly store: CatalogStore;
  readonly selfInstance: InstanceRef;
  readonly onProjectChanged?: (project: CatalogProjectRow) => Promise<void> | void;
  readonly onSessionChanged?: (session: CatalogSessionRow) => Promise<void> | void;
}): Promise<{ readonly flushedProjects: number; readonly flushedSessions: number }> {
  const { store, selfInstance, onProjectChanged, onSessionChanged } = input;
  let flushedProjects = 0;
  let flushedSessions = 0;

  if (onProjectChanged) {
    for (const proj of store.listLocalProjectsForInstance(selfInstance.deviceId, selfInstance.gatewayId)) {
      if (input.isClosed?.()) break;
      if (store.getPublishedFingerprint('project', proj.projectId) !== projectPublishFingerprint(proj)) {
        await onProjectChanged(proj);
        flushedProjects += 1;
      }
    }
  }

  if (onSessionChanged) {
    for (const sess of store.listLocalSessionsForInstance(selfInstance.deviceId, selfInstance.gatewayId)) {
      if (input.isClosed?.()) break;
      if (store.getPublishedFingerprint('session', sess.sid) !== sessionPublishFingerprint(sess)) {
        await onSessionChanged(sess);
        flushedSessions += 1;
      }
    }
  }

  return { flushedProjects, flushedSessions };
}

export async function syncProjectsOnly(input: {
  readonly store: CatalogStore;
  readonly selfInstance: InstanceRef;
  readonly deviceName: string;
  readonly listLocalProjects?: () => Promise<readonly LocalProjectInput[]>;
  readonly runtimeId?: string;
  readonly onProjectChanged?: (project: CatalogProjectRow) => Promise<void> | void;
}): Promise<{
  readonly syncedProjects: number;
  readonly changedProjects: number;
  readonly dirToProject: Map<string, { projectId: string; locationId: string }>;
  readonly partialDirectories: readonly string[];
}> {
  const { store, selfInstance, deviceName, listLocalProjects, onProjectChanged } = input;
  const runtimeId = input.runtimeId ?? selfInstance.runtimeId;
  const instance: InstanceRef = {
    deviceId: selfInstance.deviceId,
    gatewayId: selfInstance.gatewayId,
    runtimeId,
  };
  let syncedProjects = 0;
  let changedProjects = 0;
  const dirToProject = new Map<string, { projectId: string; locationId: string }>();
  const partialDirs = new Set<string>();

  let localProjects: readonly LocalProjectInput[];
  try {
    localProjects = listLocalProjects ? await listLocalProjects() : [];
    store.setDirectoryPartial('__projects__', false);
  } catch {
    store.setDirectoryPartial('__projects__', true);
    partialDirs.add('__projects__');
    return {
      syncedProjects,
      changedProjects,
      dirToProject,
      partialDirectories: [...partialDirs],
    };
  }

  for (const proj of localProjects) {
    if (isNonLocalProject(proj)) continue;
    const primaryDir = normalizeDir(proj.path);
    const rawPaths = proj.paths;
    const extraDirs = Array.isArray(rawPaths)
      ? rawPaths
          .filter((entry): entry is string => typeof entry === 'string' && !isNonLocalDirectory(entry))
          .map(normalizeDir)
          .filter(Boolean)
      : [];
    const dirs = [...new Set([primaryDir, ...extraDirs].filter((d) => Boolean(d) && !isNonLocalDirectory(d)))];
    if (dirs.length === 0) continue;

    let projectId: string | undefined;
    let latestProject: CatalogProjectRow | undefined;
    let projectChanged = false;
    const projectName = proj.label?.trim() || path.basename(dirs[0]!) || dirs[0]!;

    for (const dir of dirs) {
      const reg = store.registerProjectAndLocation({
        ...(projectId ? { projectId } : {}),
        name: projectName,
        iconRef: proj.iconRef,
        color: proj.color,
        instance,
        sourceDeviceName: deviceName,
        workspaceRef: dir,
        checkoutRef: proj.checkoutRef,
        label: proj.label,
      });
      projectId = reg.project.projectId;
      latestProject = reg.project;
      if (reg.changed) projectChanged = true;
      dirToProject.set(dir, { projectId: reg.project.projectId, locationId: reg.location.locationId });
    }
    syncedProjects += 1;
    if (latestProject) {
      const needsPublish = projectChanged || store.getPublishedFingerprint('project', latestProject.projectId) !== projectPublishFingerprint(latestProject);
      if (needsPublish) {
        if (projectChanged) changedProjects += 1;
        if (onProjectChanged) {
          try {
            await onProjectChanged(latestProject);
          } catch {
            for (const dir of dirs) {
              partialDirs.add(dir);
              store.setDirectoryPartial(dir, true);
            }
          }
        }
      }
    }
  }
  return { syncedProjects, changedProjects, dirToProject, partialDirectories: [...partialDirs] };
}

export async function syncLocalAuthority(input: {
  readonly scanChanges?: ReadonlyMap<string, string | null>;
  readonly isClosed?: () => boolean;
  readonly store: CatalogStore;
  readonly selfInstance: InstanceRef;
  readonly deviceName: string;
  readonly listLocalProjects?: () => Promise<readonly LocalProjectInput[]>;
  readonly sessionSource?: LocalSessionSource;
  readonly now: () => number;
  readonly directories?: readonly string[];
  readonly runtimeId?: string;
  readonly includeArchived?: boolean;
  readonly includeChildren?: boolean;
  readonly onStage?: (stage: 'preparing_local' | 'uploading_local') => void;
  readonly onProjectChanged?: (project: CatalogProjectRow) => Promise<void> | void;
  readonly onSessionChanged?: (session: CatalogSessionRow, deletedAt?: number) => Promise<void> | void;
  readonly onSealDirty?: (sid: string) => void;
}): Promise<{
  readonly syncedProjects: number;
  readonly syncedSessions: number;
  readonly partialDirectories: readonly string[];
  readonly complete: boolean;
}> {
  const { store, selfInstance, deviceName, listLocalProjects, sessionSource, now, onStage, onProjectChanged, onSessionChanged } = input;
  onStage?.('preparing_local');
  const runtimeId = input.runtimeId ?? selfInstance.runtimeId;
  const instance: InstanceRef = {
    deviceId: selfInstance.deviceId,
    gatewayId: selfInstance.gatewayId,
    runtimeId,
  };

  let uploadSignalled = false;
  const notifyUpload = () => {
    if (!uploadSignalled) {
      uploadSignalled = true;
      onStage?.('uploading_local');
    }
  };
  const wrappedProjectChanged = onProjectChanged
    ? async (project: CatalogProjectRow) => {
        notifyUpload();
        await onProjectChanged(project);
      }
    : undefined;
  const wrappedSessionChanged = onSessionChanged
    ? async (session: CatalogSessionRow) => {
        notifyUpload();
        await onSessionChanged(session);
      }
    : undefined;

  const projSync = await syncProjectsOnly({
    store,
    selfInstance,
    deviceName,
    listLocalProjects,
    runtimeId,
    onProjectChanged: wrappedProjectChanged,
  });
  let syncedProjects = projSync.syncedProjects;
  const dirToProject = projSync.dirToProject;
  let syncedSessions = 0;
  const partialDirectories = new Set<string>(projSync.partialDirectories);

  if (projSync.partialDirectories.includes('__projects__') || !sessionSource?.listSessionsPage) {
    const allPartial = store.listPartialDirectories();
    for (const p of partialDirectories) {
      if (!allPartial.includes(p)) allPartial.push(p);
    }
    return {
      syncedProjects,
      syncedSessions,
      partialDirectories: allPartial,
      complete: allPartial.length === 0,
    };
  }

  const targetDirs: Array<string | undefined> =
    input.directories && input.directories.length > 0
      ? input.directories.map(normalizeDir).filter(Boolean)
      : dirToProject.size > 0
        ? [...dirToProject.keys()]
        : [undefined];

  const nativeToSid = new Map<string, string>();
  const pendingParentMap = new Map<string, { sid: string; parentNativeId: string; workspaceKey: string; dirLabel: string }>();
  for (const saved of store.listPendingParentLinks()) {
    pendingParentMap.set(saved.sid, { ...saved });
  }

  for (const dir of targetDirs) {
    const dirLabel = dir ?? '__all__';
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    let dirFailed = partialDirectories.has(dirLabel);

    try {
      while (true) {
        if (input.isClosed?.()) throw new Error('Catalog closed');
        const page = await sessionSource.listSessionsPage({
          runtimeId,
          directory: dir,
          cursor,
          limit: 100,
          includeArchived: input.includeArchived ?? true,
          includeChildren: input.includeChildren ?? true,
        });
        if (input.isClosed?.()) throw new Error('Catalog closed');
        if (page.truncated) {
          dirFailed = true;
        }
        for (const raw of page.items) {
          if (!raw || typeof raw.id !== 'string' || !raw.id) continue;
          if (!isVisibleSession(raw as unknown as Record<string, unknown>)) continue;

          const rawDir = normalizeDir(raw.location?.directory ?? raw.directory ?? raw.project?.worktree ?? dir);
          if (!rawDir || isNonLocalSession(raw, rawDir)) continue;
          let binding = dirToProject.get(rawDir);
          if (!binding) {
            const reg = store.registerProjectAndLocation({
              name: path.basename(rawDir) || rawDir,
              instance,
              sourceDeviceName: deviceName,
              workspaceRef: rawDir,
              preserveExistingName: true,
            });
            binding = { projectId: reg.project.projectId, locationId: reg.location.locationId };
            dirToProject.set(rawDir, binding);
            syncedProjects += 1;
            const projNeedsPublish = reg.changed || store.getPublishedFingerprint('project', reg.project.projectId) !== projectPublishFingerprint(reg.project);
            if (projNeedsPublish && wrappedProjectChanged) {
              await wrappedProjectChanged(reg.project);
            }
          }

          const nativeWorkspaceId = raw.projectID || rawDir;
          const { map } = store.resolveOrCreateSourceMap({
            gatewayId: instance.gatewayId,
            runtimeId: instance.runtimeId,
            nativeWorkspaceId,
            nativeSessionId: raw.id,
            localDirectory: rawDir,
          });
          nativeToSid.set(`${nativeWorkspaceId}\0${raw.id}`, map.sid);

          const parentNativeId = typeof raw.parentID === 'string' && raw.parentID ? raw.parentID : undefined;
          const parentSid = parentNativeId
            ? nativeToSid.get(`${nativeWorkspaceId}\0${parentNativeId}`) ??
              store.findSidByNativeSessionId(parentNativeId) ??
              undefined
            : undefined;
          const forkNative = forkSourceID(raw as { fork?: unknown });
          const forkSourceSid = forkNative
            ? nativeToSid.get(`${nativeWorkspaceId}\0${forkNative}`) ??
              store.findSidByNativeSessionId(forkNative) ??
              forkNative
            : undefined;

          const ts = now();
          const existing = store.getSession(map.sid, true);
          const change = input.scanChanges?.get(`${runtimeId}\0${raw.id}`);
          const createdAt = raw.time?.created ?? existing?.createdAt ?? ts;
          const rawUpdated = raw.time?.updated;
          const isStaleFromScan =
            Boolean(existing) &&
            typeof rawUpdated === 'number' &&
            rawUpdated < existing!.updatedAt &&
            !(typeof raw.contentRevision === 'number' && raw.contentRevision > existing!.contentRevision);
          const updatedAt = isStaleFromScan
            ? existing!.updatedAt
            : (rawUpdated ?? existing?.updatedAt ?? createdAt);
          const activityUpdatedAt = Math.max(updatedAt, createdAt, existing?.activityUpdatedAt ?? 0);
          const archivedAt = isStaleFromScan
            ? existing!.archivedAt
            : raw.time !== undefined
              ? (typeof raw.time.archived === 'number' ? raw.time.archived : 0)
              : (existing?.archivedAt ?? 0);
          const nextTitle =
            !isStaleFromScan && typeof raw.title === 'string'
              ? raw.title
              : (existing?.title ?? '');
          const upserted = store.upsertSessionLink({
            sid: map.sid,
            projectId: binding.projectId,
            locationId: binding.locationId,
            parentSid,
            forkSourceSid,
            title: change ?? nextTitle,
            sourceDeviceName: deviceName,
            writer: {
              ...instance,
              epoch: existing?.writer.epoch ?? 1,
            },
            contentRevision:
              typeof raw.contentRevision === 'number'
                ? Math.max(raw.contentRevision, existing?.contentRevision ?? 0)
                : Math.max(existing?.contentRevision ?? 0, 1),
            lastSettledTurn: raw.lastSettledTurn,
            activityUpdatedAt,
            createdAt,
            updatedAt,
            archivedAt,
          });
          if (upserted.accepted) {
            if (change === null) {
              store.deleteSession(map.sid);
              pendingParentMap.delete(map.sid);
              await onSessionChanged?.(upserted.session, now());
              continue;
            }
            syncedSessions += 1;
            if (parentNativeId && !parentSid) {
              pendingParentMap.set(map.sid, { sid: map.sid, parentNativeId, workspaceKey: nativeWorkspaceId, dirLabel });
            } else if (parentSid) {
              pendingParentMap.delete(map.sid);
            }
            let sealMarkedDirty = false;
            if (typeof raw.lastSettledTurn === 'string' && raw.lastSettledTurn) {
              store.markSealChecked(upserted.session);
            } else {
              const sealCheck = store.getSealCheck(upserted.session.sid);
              const needsSeal =
                !existing ||
                !sealCheck ||
                sealCheck.writerEpoch !== upserted.session.writer.epoch ||
                upserted.session.updatedAt > sealCheck.checkedUpdatedAt ||
                (typeof raw.contentRevision === 'number' && upserted.session.contentRevision > sealCheck.checkedRevision);
              if (needsSeal) {
                store.markSealDirty(upserted.session.sid, upserted.session.writer.epoch);
                sealMarkedDirty = true;
              }
            }
            const sessNeedsPublish =
              upserted.changed || store.getPublishedFingerprint('session', upserted.session.sid) !== sessionPublishFingerprint(upserted.session);
            if (sessNeedsPublish && wrappedSessionChanged) {
              await wrappedSessionChanged(upserted.session);
            } else if (sealMarkedDirty) {
              input.onSealDirty?.(upserted.session.sid);
            }
          }
        }

        // Persist unresolved cross-page parent links after each page so restart never loses them
        if (pendingParentMap.size > 0) {
          store.savePendingParentLinks([...pendingParentMap.values()]);
        }

        if (!page.nextCursor) break;
        if (page.nextCursor === cursor || seenCursors.has(page.nextCursor)) {
          // Repeated cursor -> mark partial without deleting anything
          dirFailed = true;
          break;
        }
        seenCursors.add(page.nextCursor);
        cursor = page.nextCursor;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } catch (error) {
      if (input.isClosed?.()) throw error;
      dirFailed = true;
    }

    if (dirFailed) {
      partialDirectories.add(dirLabel);
      store.setDirectoryPartial(dirLabel, true);
    } else {
      store.setDirectoryPartial(dirLabel, false);
    }
  }

  // Resolve any child links whose parent arrived on a later page or after restart
  const remainingPendingLinks: Array<{ sid: string; parentNativeId: string; workspaceKey: string; dirLabel: string }> = [];
  for (const link of pendingParentMap.values()) {
    const child = store.getSession(link.sid);
    if (!child) continue;
    const parentSid =
      nativeToSid.get(`${link.workspaceKey}\0${link.parentNativeId}`) ??
      store.findSidByNativeSessionId(link.parentNativeId) ??
      undefined;
    if (!parentSid) {
      remainingPendingLinks.push(link);
      partialDirectories.add(link.dirLabel);
      store.setDirectoryPartial(link.dirLabel, true);
      continue;
    }
    const updated = store.upsertSessionLink({
      sid: child.sid,
      projectId: child.projectId,
      locationId: child.locationId,
      parentSid,
      forkSourceSid: child.forkSourceSid,
      title: child.title,
      sourceDeviceName: child.sourceDeviceName,
      writer: child.writer,
      contentRevision: child.contentRevision,
      lastSettledTurn: child.lastSettledTurn,
      activityUpdatedAt: child.activityUpdatedAt,
      createdAt: child.createdAt,
      updatedAt: child.updatedAt,
      archivedAt: child.archivedAt,
    });
    if (updated.accepted) {
      const sessNeedsPublish =
        updated.changed || store.getPublishedFingerprint('session', updated.session.sid) !== sessionPublishFingerprint(updated.session);
      if (sessNeedsPublish && wrappedSessionChanged) {
        try {
          await wrappedSessionChanged(updated.session);
        } catch {
          remainingPendingLinks.push(link);
          partialDirectories.add(link.dirLabel);
          store.setDirectoryPartial(link.dirLabel, true);
        }
      }
    }
  }
  store.savePendingParentLinks(remainingPendingLinks);

  const allPartial = store.listPartialDirectories();
  for (const p of partialDirectories) {
    if (!allPartial.includes(p)) allPartial.push(p);
  }
  return {
    syncedProjects,
    syncedSessions,
    partialDirectories: allPartial,
    complete: allPartial.length === 0,
  };
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export async function ingestLocalSourceEvent(input: {
  readonly scanChanges?: Map<string, string | null>;
  readonly event: CatalogSourceEvent;
  readonly store: CatalogStore;
  readonly selfInstance: InstanceRef;
  readonly deviceName: string;
  readonly listLocalProjects?: () => Promise<readonly LocalProjectInput[]>;
  readonly sessionSource?: LocalSessionSource;
  readonly now: () => number;
  readonly onProjectChanged?: (project: CatalogProjectRow) => Promise<void> | void;
  readonly onSessionChanged?: (session: CatalogSessionRow, deletedAt?: number) => Promise<void> | void;
  readonly onSealDirty?: (sid: string) => void;
}): Promise<void> {
  const { event, store, selfInstance, deviceName, listLocalProjects, sessionSource, now, onProjectChanged, onSessionChanged } = input;
  const type = event.type.replace(/\.\d+$/, '');

  // Project catalog updates: incremental project-only sync (no session rescan!)
  if (type === 'yuri:project-order-changed' || type === 'project.created' || type === 'project.updated') {
    await syncProjectsOnly({
      store,
      selfInstance,
      deviceName,
      listLocalProjects,
      onProjectChanged,
    });
    return;
  }

  const props = asObj(event.properties) ?? {};
  const info =
    asObj(props.info) ??
    asObj(props.session) ??
    (typeof props.id === 'string' && asObj(props.location) ? props : undefined);

  const nativeSessionId =
    event.sessionId ??
    (typeof props.sessionID === 'string' ? props.sessionID : undefined) ??
    (typeof props.sessionId === 'string' ? props.sessionId : undefined) ??
    (typeof info?.sessionID === 'string' ? info.sessionID : undefined) ??
    (typeof info?.id === 'string' ? info.id : undefined);

  if (!nativeSessionId) return;

  const runtimeId = event.runtimeId ?? selfInstance.runtimeId;
  const instance: InstanceRef = {
    deviceId: selfInstance.deviceId,
    gatewayId: selfInstance.gatewayId,
    runtimeId,
  };

  if (type === 'session.deleted') {
    input.scanChanges?.set(`${runtimeId}\0${nativeSessionId}`, null);
    const sid = store.findSidByNativeSessionId(nativeSessionId);
    if (!sid) return;
    const existing = store.getSession(sid, true);
    const deleted = store.deleteSession(sid);
    if (deleted.deleted && existing) {
      await onSessionChanged?.(existing, now());
    }
    return;
  }

  if (type === 'session.renamed') {
    const sid = store.findSidByNativeSessionId(nativeSessionId);
    const nextTitle = typeof props.title === 'string' ? props.title : undefined;
    const key = `${runtimeId}\0${nativeSessionId}`;
    if (nextTitle !== undefined && input.scanChanges?.get(key) !== null) input.scanChanges?.set(key, nextTitle);
    if (sid && nextTitle !== undefined) {
      const renamed = store.renameSession(sid, nextTitle);
      if (renamed.ok && renamed.changed && renamed.session) {
        await onSessionChanged?.(renamed.session);
      }
      return;
    }
  }

  // Upsert a single raw session record (from event payload or on-demand single-session get)
  const upsertSingleRaw = async (
    raw: RawUpstreamSession,
    fallbackDir?: string,
    sealOpts?: { readonly explicitSeal?: string; readonly markSealDirty?: boolean },
  ) => {
    if (!raw || typeof raw.id !== 'string' || !raw.id) return;
    if (!isVisibleSession(raw as unknown as Record<string, unknown>)) return;
    const rawDir = normalizeDir(raw.location?.directory ?? raw.directory ?? raw.project?.worktree ?? fallbackDir);
    if (!rawDir) return;
    const projReg = store.registerProjectAndLocation({
      name: path.basename(rawDir) || rawDir,
      instance,
      sourceDeviceName: deviceName,
      workspaceRef: rawDir,
      preserveExistingName: true,
    });
    if (projReg.changed) await onProjectChanged?.(projReg.project);

    const nativeWorkspaceId = raw.projectID || rawDir;
    const { map } = store.resolveOrCreateSourceMap({
      gatewayId: instance.gatewayId,
      runtimeId: instance.runtimeId,
      nativeWorkspaceId,
      nativeSessionId: raw.id,
      localDirectory: rawDir,
    });
    const existing = store.getSession(map.sid, true);
    const parentSid =
      typeof raw.parentID === 'string' && raw.parentID
        ? store.findSidByNativeSessionId(raw.parentID) ?? undefined
        : undefined;
    const forkNative = forkSourceID(raw as { fork?: unknown });
    const forkSourceSid = forkNative ? store.findSidByNativeSessionId(forkNative) ?? forkNative : undefined;

    const ts = event.timestamp || now();
    const nextProjectId = projReg.project.projectId;
    const nextLocationId = projReg.location.locationId;
    const nextParentSid = parentSid ?? existing?.parentSid;
    const nextForkSourceSid = forkSourceSid ?? existing?.forkSourceSid;
    const isStaleSessionUpdated =
      Boolean(existing) &&
      type === 'session.updated' &&
      typeof raw.time?.updated === 'number' &&
      raw.time.updated < existing!.updatedAt &&
      !(typeof raw.contentRevision === 'number' && raw.contentRevision > existing!.contentRevision);
    const nextTitle =
      !isStaleSessionUpdated && typeof raw.title === 'string'
        ? raw.title
        : (existing?.title ?? '');
    const nextArchivedAt =
      raw.time !== undefined
        ? (typeof raw.time.archived === 'number' ? raw.time.archived : 0)
        : (existing?.archivedAt ?? 0);
    const authoritativeSeal =
      (typeof raw.lastSettledTurn === 'string' && raw.lastSettledTurn ? raw.lastSettledTurn : undefined) ??
      sealOpts?.explicitSeal;
    const nextLastSettledTurn = authoritativeSeal ?? existing?.lastSettledTurn;
    const nextContentRevision =
      typeof raw.contentRevision === 'number'
        ? Math.max(raw.contentRevision, existing?.contentRevision ?? 0)
        : (existing?.contentRevision ?? 1);
    const nextSourceDeviceName = deviceName ?? existing?.sourceDeviceName;

    // Skip metadata-only session.updated churn with zero catalog-visible business diff (prevents write amplification & spurious reorder)
    if (existing && !sealOpts?.markSealDirty) {
      const hasBusinessDiff =
        existing.projectId !== nextProjectId ||
        existing.locationId !== nextLocationId ||
        (existing.parentSid ?? undefined) !== (nextParentSid ?? undefined) ||
        (existing.forkSourceSid ?? undefined) !== (nextForkSourceSid ?? undefined) ||
        existing.title !== nextTitle ||
        existing.archivedAt !== nextArchivedAt ||
        (existing.lastSettledTurn ?? undefined) !== (nextLastSettledTurn ?? undefined) ||
        existing.contentRevision !== nextContentRevision ||
        (existing.sourceDeviceName ?? undefined) !== (nextSourceDeviceName ?? undefined);
      if (!hasBusinessDiff) return;
    }

    const createdAt = raw.time?.created ?? existing?.createdAt ?? ts;
    const updatedAt = Math.max(raw.time?.updated ?? ts, existing?.updatedAt ?? 0);
    // Preserve existing activityUpdatedAt on non-activity metadata updates (rename/archive/move never reorder catalog)
    const activityUpdatedAt = existing ? existing.activityUpdatedAt : updatedAt;
    const up = store.upsertSessionLink({
      sid: map.sid,
      projectId: nextProjectId,
      locationId: nextLocationId,
      parentSid: nextParentSid,
      forkSourceSid: nextForkSourceSid,
      title: nextTitle,
      sourceDeviceName: nextSourceDeviceName,
      writer: { ...instance, epoch: existing?.writer.epoch ?? 1 },
      contentRevision: nextContentRevision,
      lastSettledTurn: nextLastSettledTurn,
      activityUpdatedAt,
      createdAt,
      updatedAt,
      archivedAt: nextArchivedAt,
    });
    if (up.accepted) {
      if (authoritativeSeal) {
        store.markSealChecked(up.session);
      } else if (sealOpts?.markSealDirty) {
        store.markSealDirty(up.session.sid, up.session.writer.epoch);
      }
      if (up.changed) {
        await onSessionChanged?.(up.session);
      } else if (sealOpts?.markSealDirty) {
        input.onSealDirty?.(up.session.sid);
      }
    }
  };

  if (type === 'session.created' || type === 'session.updated' || type === 'session.forked' || type === 'session.moved') {
    if (info && typeof info.id === 'string') {
      await upsertSingleRaw(info as unknown as RawUpstreamSession, event.directory);
      return;
    }
    if (sessionSource?.getSession) {
      const fetched = await sessionSource.getSession(nativeSessionId, runtimeId).catch(() => null);
      if (fetched) {
        await upsertSingleRaw(fetched, event.directory);
      }
    }
    return;
  }

  // Activity-advancing events: advance single session without touching anything else
  const isUserMessage =
    type === 'message.updated' &&
    (() => {
      const msg = asObj(props.info) ?? asObj(props.message);
      const role = msg?.role ?? msg?.type;
      return Boolean(msg && role === 'user' && msg.clientRole !== 'system');
    })();

  const isTurnCompleted = type === 'turn.completed' || type === 'session.execution.succeeded';
  const explicitMessageId =
    isTurnCompleted && typeof props.messageID === 'string' && props.messageID.trim()
      ? props.messageID.trim()
      : undefined;

  if (
    type === 'session.execution.started' ||
    isTurnCompleted ||
    type === 'session.inbox.enqueued' ||
    isUserMessage
  ) {
    const sid = store.findSidByNativeSessionId(nativeSessionId);
    if (!sid) {
      if (sessionSource?.getSession) {
        const fetched = await sessionSource.getSession(nativeSessionId, runtimeId).catch(() => null);
        if (fetched) {
          await upsertSingleRaw(fetched, event.directory, {
            explicitSeal: explicitMessageId,
            markSealDirty: isTurnCompleted && !explicitMessageId,
          });
        }
      }
      return;
    }
    const existing = store.getSession(sid, true);
    if (!existing) return;
    const at = Math.max(event.timestamp || now(), existing.activityUpdatedAt);
    const up = store.upsertSessionLink({
      sid: existing.sid,
      projectId: existing.projectId,
      locationId: existing.locationId,
      parentSid: existing.parentSid,
      forkSourceSid: existing.forkSourceSid,
      title: existing.title,
      sourceDeviceName: existing.sourceDeviceName,
      writer: existing.writer,
      contentRevision:
        isTurnCompleted || isUserMessage
          ? existing.contentRevision + 1
          : existing.contentRevision,
      lastSettledTurn: explicitMessageId ?? existing.lastSettledTurn,
      activityUpdatedAt: at,
      createdAt: existing.createdAt,
      updatedAt: Math.max(existing.updatedAt, at),
      archivedAt: existing.archivedAt,
    });
    if (up.accepted) {
      if (isTurnCompleted) {
        if (explicitMessageId) {
          store.markSealChecked(up.session);
        } else {
          store.markSealDirty(up.session.sid, up.session.writer.epoch);
        }
      }
      if (up.changed) {
        await onSessionChanged?.(up.session);
      } else if (isTurnCompleted && !explicitMessageId) {
        input.onSealDirty?.(up.session.sid);
      }
    }
  }
}
