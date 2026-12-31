import crypto from 'node:crypto';
import path from 'node:path';
import { trimTrailingSlashes } from '../../../core/values.ts';
import type { Replica } from '../contracts.ts';
import { forkSourceID, isVisibleSession } from '../../sessions/session-index.ts';
import type { CatalogStore } from './store.ts';
import { stableId } from './store.ts';
import type {
  CatalogChangeNotification,
  CatalogLocationRow,
  CatalogProjectRow,
  CatalogSessionRow,
  CatalogSourceEvent,
  InstanceRef,
  LegacyMigrationEntry,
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

export function createReplicaBridge(input: {
  readonly replica: Replica;
  readonly store: CatalogStore;
  readonly spaceId: string;
  readonly onChange: (notification: CatalogChangeNotification) => void;
}) {
  const { replica, store, spaceId, onChange } = input;
  const projectScope = `catalog:${spaceId}:projects`;
  const orgScope = `catalog:${spaceId}:org`;
  let applyingRemote = false;
  let writingLocal = false;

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

  const publishProject = async (project: CatalogProjectRow): Promise<void> => {
    const payload: ReplicatedProjectPayload = {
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
    const key = `project/${project.projectId}`;
    writingLocal = true;
    try {
      await replica.write(projectScope, [{ key, value: JSON.stringify(payload) }]);
    } finally {
      writingLocal = false;
    }
    notifyScope(projectScope, [key]);
  };

  const publishSession = async (session: CatalogSessionRow, deletedAt?: number): Promise<void> => {
    // Whitelist ONLY lightweight catalog fields — strictly 0 bytes of transcript, tools, prompts, attachments, or local paths
    const payload: ReplicatedSessionPayload = {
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
    const key = `session/${session.sid}`;
    writingLocal = true;
    try {
      await replica.write(session.partitionScope, [{ key, value: JSON.stringify(payload) }]);
    } finally {
      writingLocal = false;
    }
    notifyScope(session.partitionScope, [key]);
  };

  const publishOrgField = async (org: ReplicatedOrgPayload): Promise<void> => {
    const key = `org/${org.collectionId}/${org.resourceId}/${org.field}`;
    writingLocal = true;
    try {
      await replica.write(orgScope, [{ key, value: JSON.stringify(org) }]);
    } finally {
      writingLocal = false;
    }
    notifyScope(orgScope, [key]);
  };

  const applyKeyFromReplica = (scope: string, key: string): boolean => {
    const values = replica.get(scope, key);
    if (!values || values.length === 0) return false;
    let appliedAny = false;
    for (const raw of values) {
      if (raw === null) {
        if (key.startsWith('session/')) {
          const sid = key.slice('session/'.length);
          store.deleteSession(sid);
          appliedAny = true;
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
        const p = obj as unknown as ReplicatedProjectPayload;
        for (const loc of p.locations) {
          store.registerProjectAndLocation({
            projectId: p.projectId,
            locationId: loc.locationId,
            name: p.name,
            iconRef: p.iconRef,
            color: p.color,
            instance: loc.instance,
            sourceDeviceName: loc.sourceDeviceName,
            workspaceRef: loc.workspaceRef,
            checkoutRef: loc.checkoutRef,
            label: loc.label,
          });
        }
        appliedAny = true;
      } else if (obj.kind === 'session') {
        const s = obj as unknown as ReplicatedSessionPayload;
        if (typeof s.deletedAt === 'number' && s.deletedAt > 0) {
          store.deleteSession(s.sid);
          appliedAny = true;
        } else {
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
          if (res.accepted) appliedAny = true;
        }
      } else if (obj.kind === 'org') {
        const o = obj as unknown as ReplicatedOrgPayload;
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
    }
    return appliedAny;
  };

  const unsubscribe = replica.subscribe((scope, keys) => {
    if (!scope.startsWith(`catalog:${spaceId}:`)) return;
    if (applyingRemote || writingLocal) return;
    applyingRemote = true;
    try {
      const changedKeys: string[] = [];
      for (const key of keys) {
        if (applyKeyFromReplica(scope, key)) {
          changedKeys.push(key);
        }
      }
      const vector = replica.vector(scope);
      store.updatePartitionVector(scope, vector);
      if (changedKeys.length > 0) {
        onChange({
          scope,
          revision: store.getCatalogRevision(),
          keys: changedKeys,
          vector,
        });
      }
    } finally {
      applyingRemote = false;
    }
  });

  const hydrateScope = (scope: string): VectorClock => {
    for (const [key] of replica.scan(scope, '')) {
      applyKeyFromReplica(scope, key);
    }
    const vec = replica.vector(scope);
    store.updatePartitionVector(scope, vec);
    return vec;
  };

  return {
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

  const localProjects = listLocalProjects ? await listLocalProjects() : [];
  for (const proj of localProjects) {
    const dir = normalizeDir(proj.path);
    if (!dir) continue;
    const reg = store.registerProjectAndLocation({
      name: proj.label?.trim() || path.basename(dir) || dir,
      iconRef: proj.iconRef,
      color: proj.color,
      instance,
      sourceDeviceName: deviceName,
      workspaceRef: dir,
      checkoutRef: proj.checkoutRef,
      label: proj.label,
    });
    dirToProject.set(dir, { projectId: reg.project.projectId, locationId: reg.location.locationId });
    syncedProjects += 1;
    if (reg.changed) {
      changedProjects += 1;
      await onProjectChanged?.(reg.project);
    }
  }
  return { syncedProjects, changedProjects, dirToProject };
}

export async function syncLocalAuthority(input: {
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
  readonly onProjectChanged?: (project: CatalogProjectRow) => Promise<void> | void;
  readonly onSessionChanged?: (session: CatalogSessionRow) => Promise<void> | void;
}): Promise<{
  readonly syncedProjects: number;
  readonly syncedSessions: number;
  readonly partialDirectories: readonly string[];
  readonly complete: boolean;
}> {
  const { store, selfInstance, deviceName, listLocalProjects, sessionSource, now, onProjectChanged, onSessionChanged } = input;
  const runtimeId = input.runtimeId ?? selfInstance.runtimeId;
  const instance: InstanceRef = {
    deviceId: selfInstance.deviceId,
    gatewayId: selfInstance.gatewayId,
    runtimeId,
  };

  const projSync = await syncProjectsOnly({
    store,
    selfInstance,
    deviceName,
    listLocalProjects,
    runtimeId,
    onProjectChanged,
  });
  let syncedProjects = projSync.syncedProjects;
  const dirToProject = projSync.dirToProject;
  let syncedSessions = 0;
  const partialDirectories = new Set<string>();

  if (!sessionSource?.listSessionsPage) {
    return {
      syncedProjects,
      syncedSessions,
      partialDirectories: store.listPartialDirectories(),
      complete: store.listPartialDirectories().length === 0,
    };
  }

  const targetDirs: Array<string | undefined> =
    input.directories && input.directories.length > 0
      ? input.directories.map(normalizeDir).filter(Boolean)
      : dirToProject.size > 0
        ? [...dirToProject.keys()]
        : [undefined];

  const nativeToSid = new Map<string, string>();
  const pendingParentLinks: Array<{ sid: string; parentNativeId: string; workspaceKey: string }> = [];

  for (const dir of targetDirs) {
    const dirLabel = dir ?? '__all__';
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    let dirFailed = false;
    let pages = 0;

    try {
      while (true) {
        if (pages >= 500) {
          dirFailed = true;
          break;
        }
        pages += 1;
        const page = await sessionSource.listSessionsPage({
          runtimeId,
          directory: dir,
          cursor,
          limit: 100,
          includeArchived: input.includeArchived ?? true,
          includeChildren: input.includeChildren ?? true,
        });
        if (page.truncated) {
          dirFailed = true;
        }
        for (const raw of page.items) {
          if (!raw || typeof raw.id !== 'string' || !raw.id) continue;
          if (!isVisibleSession(raw as unknown as Record<string, unknown>)) continue;

          const rawDir = normalizeDir(raw.location?.directory ?? raw.directory ?? raw.project?.worktree ?? dir);
          if (!rawDir) continue;
          let binding = dirToProject.get(rawDir);
          if (!binding) {
            const reg = store.registerProjectAndLocation({
              name: path.basename(rawDir) || rawDir,
              instance,
              sourceDeviceName: deviceName,
              workspaceRef: rawDir,
            });
            binding = { projectId: reg.project.projectId, locationId: reg.location.locationId };
            dirToProject.set(rawDir, binding);
            syncedProjects += 1;
            if (reg.changed) await onProjectChanged?.(reg.project);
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
          const parentSid = parentNativeId ? nativeToSid.get(`${nativeWorkspaceId}\0${parentNativeId}`) : undefined;
          const forkNative = forkSourceID(raw as { fork?: unknown });
          const forkSourceSid = forkNative ? nativeToSid.get(`${nativeWorkspaceId}\0${forkNative}`) ?? forkNative : undefined;

          const ts = now();
          const createdAt = raw.time?.created ?? ts;
          const updatedAt = raw.time?.updated ?? createdAt;
          const activityUpdatedAt = Math.max(updatedAt, createdAt);
          const existing = store.getSession(map.sid, true);
          const upserted = store.upsertSessionLink({
            sid: map.sid,
            projectId: binding.projectId,
            locationId: binding.locationId,
            parentSid,
            forkSourceSid,
            title: typeof raw.title === 'string' ? raw.title : existing?.title ?? '',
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
            archivedAt: raw.time?.archived ?? existing?.archivedAt ?? 0,
          });
          if (upserted.accepted) {
            syncedSessions += 1;
            if (parentNativeId && !parentSid) {
              pendingParentLinks.push({ sid: map.sid, parentNativeId, workspaceKey: nativeWorkspaceId });
            }
            if (upserted.changed) {
              await onSessionChanged?.(upserted.session);
            }
          }
        }

        if (!page.nextCursor) break;
        if (page.nextCursor === cursor || seenCursors.has(page.nextCursor)) {
          // Repeated cursor -> mark partial without deleting anything
          dirFailed = true;
          break;
        }
        seenCursors.add(page.nextCursor);
        cursor = page.nextCursor;
      }
    } catch {
      dirFailed = true;
    }

    if (dirFailed) {
      partialDirectories.add(dirLabel);
      store.setDirectoryPartial(dirLabel, true);
    } else {
      store.setDirectoryPartial(dirLabel, false);
    }
  }

  // Resolve any child links whose parent arrived on a later page
  for (const link of pendingParentLinks) {
    const parentSid = nativeToSid.get(`${link.workspaceKey}\0${link.parentNativeId}`);
    if (!parentSid) continue;
    const child = store.getSession(link.sid, true);
    if (!child) continue;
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
    if (updated.accepted && updated.changed) {
      await onSessionChanged?.(updated.session);
    }
  }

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
  readonly event: CatalogSourceEvent;
  readonly store: CatalogStore;
  readonly selfInstance: InstanceRef;
  readonly deviceName: string;
  readonly listLocalProjects?: () => Promise<readonly LocalProjectInput[]>;
  readonly sessionSource?: LocalSessionSource;
  readonly now: () => number;
  readonly onProjectChanged?: (project: CatalogProjectRow) => Promise<void> | void;
  readonly onSessionChanged?: (session: CatalogSessionRow, deletedAt?: number) => Promise<void> | void;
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
    if (sid && nextTitle !== undefined) {
      const renamed = store.renameSession(sid, nextTitle);
      if (renamed.ok && renamed.session) {
        await onSessionChanged?.(renamed.session);
      }
      return;
    }
  }

  // Upsert a single raw session record (from event payload or on-demand single-session get)
  const upsertSingleRaw = async (raw: RawUpstreamSession, fallbackDir?: string) => {
    if (!raw || typeof raw.id !== 'string' || !raw.id) return;
    if (!isVisibleSession(raw as unknown as Record<string, unknown>)) return;
    const rawDir = normalizeDir(raw.location?.directory ?? raw.directory ?? raw.project?.worktree ?? fallbackDir);
    if (!rawDir) return;
    const projReg = store.registerProjectAndLocation({
      name: path.basename(rawDir) || rawDir,
      instance,
      sourceDeviceName: deviceName,
      workspaceRef: rawDir,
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
    const createdAt = raw.time?.created ?? existing?.createdAt ?? ts;
    const updatedAt = Math.max(raw.time?.updated ?? ts, existing?.updatedAt ?? 0);
    const activityUpdatedAt = Math.max(updatedAt, existing?.activityUpdatedAt ?? 0);
    const up = store.upsertSessionLink({
      sid: map.sid,
      projectId: projReg.project.projectId,
      locationId: projReg.location.locationId,
      parentSid,
      forkSourceSid,
      title: typeof raw.title === 'string' ? raw.title : existing?.title ?? '',
      sourceDeviceName: deviceName,
      writer: { ...instance, epoch: existing?.writer.epoch ?? 1 },
      contentRevision:
        typeof raw.contentRevision === 'number'
          ? Math.max(raw.contentRevision, existing?.contentRevision ?? 0)
          : Math.max((existing?.contentRevision ?? 0) + (existing ? 1 : 0), 1),
      lastSettledTurn: raw.lastSettledTurn,
      activityUpdatedAt,
      createdAt,
      updatedAt,
      archivedAt: raw.time?.archived ?? existing?.archivedAt ?? 0,
    });
    if (up.accepted && up.changed) {
      await onSessionChanged?.(up.session);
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

  if (
    type === 'session.execution.started' ||
    type === 'session.execution.succeeded' ||
    type === 'turn.completed' ||
    type === 'session.inbox.enqueued' ||
    isUserMessage
  ) {
    const sid = store.findSidByNativeSessionId(nativeSessionId);
    if (!sid) {
      if (sessionSource?.getSession) {
        const fetched = await sessionSource.getSession(nativeSessionId, runtimeId).catch(() => null);
        if (fetched) await upsertSingleRaw(fetched, event.directory);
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
        type === 'turn.completed' || type === 'session.execution.succeeded' || isUserMessage
          ? existing.contentRevision + 1
          : existing.contentRevision,
      lastSettledTurn: existing.lastSettledTurn,
      activityUpdatedAt: at,
      createdAt: existing.createdAt,
      updatedAt: Math.max(existing.updatedAt, at),
      archivedAt: existing.archivedAt,
    });
    if (up.accepted && up.changed) {
      await onSessionChanged?.(up.session);
    }
  }
}

export function migrateLegacyEntries(input: {
  readonly store: CatalogStore;
  readonly entries: readonly LegacyMigrationEntry[];
  readonly now: () => number;
}): {
  readonly migrated: number;
  readonly deduplicated: number;
  readonly readOnlyUnverified: number;
  readonly rejected: number;
} {
  const { store, entries, now } = input;
  let migrated = 0;
  let deduplicated = 0;
  let readOnlyUnverified = 0;
  let rejected = 0;

  for (const entry of entries) {
    if (!entry.legacyHubId || !entry.legacyHostId || !entry.legacyResourceId) {
      rejected += 1;
      continue;
    }

    const isVerified =
      entry.verified === true &&
      Boolean(entry.gatewayId) &&
      Boolean(entry.deviceId);

    const ts = now();

    if (!isVerified) {
      // Unverified legacy entry: keep read-only, never merge across unknown origins, never use for grants
      const synthGateway = `unverified:${entry.legacyHubId}:${entry.legacyHostId}`;
      const synthDevice = `unverified:${entry.legacyHostId}`;
      const synthRuntime = entry.runtimeId ?? 'legacy';
      const workspaceRef = entry.localDirectory || `legacy://${entry.legacyHostId}/${entry.legacyResourceId}`;
      const { project, location } = store.registerProjectAndLocation({
        name: entry.projectName || 'Legacy Project',
        instance: { deviceId: synthDevice, gatewayId: synthGateway, runtimeId: synthRuntime },
        sourceDeviceName: entry.deviceName,
        workspaceRef,
      });

      let targetResourceId = project.projectId;
      if (entry.resourceKind === 'session') {
        const sid = stableId('sid_legacy', [
          store.spaceId,
          entry.legacyHubId,
          entry.legacyHostId,
          entry.legacyResourceId,
        ]);
        const existing = store.getSession(sid, true);
        store.upsertSessionLink({
          sid,
          projectId: project.projectId,
          locationId: location.locationId,
          title: entry.title ?? 'Legacy Session',
          sourceDeviceName: entry.deviceName,
          writer: { deviceId: synthDevice, gatewayId: synthGateway, runtimeId: synthRuntime, epoch: 1 },
          contentRevision: entry.contentRevision ?? 1,
          activityUpdatedAt: entry.activityUpdatedAt ?? entry.updatedAt ?? ts,
          createdAt: entry.createdAt ?? ts,
          updatedAt: entry.updatedAt ?? ts,
          archivedAt: entry.archivedAt ?? 0,
          readOnly: true,
        });
        if (existing) deduplicated += 1;
        targetResourceId = sid;
      }

      store.recordLegacyMigration({
        legacyHubId: entry.legacyHubId,
        legacyHostId: entry.legacyHostId,
        legacyResourceId: entry.legacyResourceId,
        resourceKind: entry.resourceKind,
        targetResourceId,
        verified: false,
        readOnly: true,
        metadata: { ...entry.metadata, unverified: true },
      });
      readOnlyUnverified += 1;
      migrated += 1;
      continue;
    }

    // Verified entry: deduplicate by authoritative (gatewayId, runtimeId, nativeWorkspaceId, nativeSessionId)
    const gatewayId = entry.gatewayId!;
    const runtimeId = entry.runtimeId ?? 'default';
    const deviceId = entry.deviceId!;
    const workspaceRef = normalizeDir(entry.localDirectory) || entry.nativeWorkspaceId || entry.legacyResourceId;
    const nativeWorkspaceId = entry.nativeWorkspaceId || workspaceRef;

    const projReg = store.registerProjectAndLocation({
      name: entry.projectName || path.basename(workspaceRef) || workspaceRef,
      instance: { deviceId, gatewayId, runtimeId },
      sourceDeviceName: entry.deviceName,
      workspaceRef,
    });

    let targetResourceId = projReg.project.projectId;
    if (entry.resourceKind === 'session') {
      const nativeSessionId = entry.nativeSessionId || entry.legacyResourceId;
      const source = store.resolveOrCreateSourceMap({
        gatewayId,
        runtimeId,
        nativeWorkspaceId,
        nativeSessionId,
        localDirectory: entry.localDirectory ?? '',
      });
      if (!source.created) {
        deduplicated += 1;
      }
      const existing = store.getSession(source.map.sid, true);
      store.upsertSessionLink({
        sid: source.map.sid,
        projectId: projReg.project.projectId,
        locationId: projReg.location.locationId,
        title: entry.title ?? existing?.title ?? '',
        sourceDeviceName: entry.deviceName ?? existing?.sourceDeviceName,
        writer: {
          deviceId,
          gatewayId,
          runtimeId,
          epoch: existing?.writer.epoch ?? 1,
        },
        contentRevision: Math.max(entry.contentRevision ?? 1, existing?.contentRevision ?? 0),
        activityUpdatedAt: Math.max(entry.activityUpdatedAt ?? entry.updatedAt ?? ts, existing?.activityUpdatedAt ?? 0),
        createdAt: existing?.createdAt ?? entry.createdAt ?? ts,
        updatedAt: Math.max(entry.updatedAt ?? ts, existing?.updatedAt ?? 0),
        archivedAt: entry.archivedAt ?? existing?.archivedAt ?? 0,
        readOnly: false,
      });
      targetResourceId = source.map.sid;
    } else if (!projReg.created) {
      deduplicated += 1;
    }

    store.recordLegacyMigration({
      legacyHubId: entry.legacyHubId,
      legacyHostId: entry.legacyHostId,
      legacyResourceId: entry.legacyResourceId,
      resourceKind: entry.resourceKind,
      targetResourceId,
      verified: true,
      verifiedGatewayId: gatewayId,
      verifiedRuntimeId: runtimeId,
      readOnly: false,
      metadata: entry.metadata,
    });
    migrated += 1;
  }

  return { migrated, deduplicated, readOnlyUnverified, rejected };
}
