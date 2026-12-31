import { Effect } from 'effect';
import type { CanonicalEventBusService } from '../../../core/event-bus.ts';
import type { CanonicalEvent } from '../../../core/types.ts';
import type { PublicClient } from '../../auth/client-auth.ts';
import { isClientActive } from '../../auth/client-auth.ts';
import { localProjects, type Settings, type SettingsStore } from '../../config/settings-store.ts';
import type { SessionUpstreamService } from '../../sessions/shared.ts';
import type { CatalogSourceEvent } from '../catalog/types.ts';
import type { MigrationRuntimeGate } from './runtime-gate.ts';
import type {
  LegacyBaselineSessionItem,
  LegacyInventorySource,
  LegacyNetworkControl,
  LegacyPairingInfo,
  LegacyPendingCommandInfo,
  LegacyPendingTaskInfo,
  LegacyProjectInfo,
  LegacySessionInfo,
  MigrationAccountsPort,
  MigrationEntryMode,
  MigrationOptions,
  MigrationPendingGuard,
  ServiceCutoverHooks,
  SwarmCutoverService,
} from './types.ts';

export interface GatewayMigrationAuthLike {
  readonly clients: {
    readonly list: () => Promise<readonly PublicClient[]>;
    readonly revoke: (id: string) => Promise<{ readonly revoked: boolean }>;
  };
  readonly pairing: {
    readonly listPending: () => Promise<
      readonly {
        readonly id: string;
        readonly label?: string;
        readonly usesRelay: boolean;
      }[]
    >;
    readonly cancel: (id: string) => Promise<{ readonly cancelled: boolean }>;
  };
}

export interface GatewayMigrationRelayLike {
  readonly isHostAllowed: () => boolean;
  readonly getStatus: () => Promise<Record<string, unknown>>;
  readonly disable: () => Promise<Record<string, unknown>>;
  readonly stop: () => void;
}

export interface GatewayMigrationSupervisorLike {
  readonly defaultInstanceId: () => string;
  readonly listInstances: () => Effect.Effect<
    ReadonlyArray<{ readonly id: string; readonly driverKind?: string; readonly label?: string }>
  >;
}

export interface GatewayMigrationMessageQueueLike {
  readonly snapshot: () => {
    readonly scopes: ReadonlyArray<{
      readonly scopeID: string;
      readonly directory: string;
      readonly sessionID: string;
      readonly itemCount: number;
    }>;
  };
  readonly getScope: (
    scopeID: string,
    opts?: { readonly offset?: number; readonly limit?: number },
  ) => {
    readonly items: ReadonlyArray<Record<string, unknown>>;
    readonly nextOffset?: number;
  };
  readonly getAuthority?: () => { readonly authority: 'shadow' | 'active' | 'paused'; readonly generation: number };
  readonly setAuthority?: (authority: 'shadow' | 'active' | 'paused', expectedGeneration: number) => unknown;
}

export interface GatewayMigrationSessionsLike {
  readonly index: {
    readonly snapshot: () => Record<string, unknown>;
    readonly archivePage: (
      cursor: string | null,
      includeTasks: boolean,
      directory?: string,
    ) => Promise<Record<string, unknown>>;
  };
  readonly messageQueue: {
    readonly queue: GatewayMigrationMessageQueueLike;
  };
  readonly upstream: SessionUpstreamService;
}

export interface GatewayMigrationScheduledTasksLike {
  readonly listRuns: (query?: {
    readonly limit?: number;
    readonly cursor?: string | null;
  }) => {
    readonly runs: ReadonlyArray<Record<string, unknown>>;
    readonly nextCursor: string | null;
    readonly complete: boolean;
  };
}

export interface GatewayMigrationAssistantsLike {
  readonly scheduledTasks: GatewayMigrationScheduledTasksLike;
  readonly policies?: {
    readonly question?: { readonly syncEnabled?: (enabled: boolean) => void };
  };
}

export interface GatewayMigrationRemoteHostsLike {
  readonly hubId: string;
  readonly list: () => Promise<{
    readonly supported?: boolean;
    readonly hubId?: string;
    readonly hosts?: ReadonlyArray<{ readonly id: string; readonly name?: string; readonly instanceId?: string }>;
  }>;
  readonly projects: (
    hostId?: string,
  ) => ReadonlyArray<{
    readonly id: string;
    readonly hostId: string;
    readonly instanceId?: string;
    readonly remoteProjectId?: string;
    readonly path: string;
    readonly label?: string;
  }>;
  readonly disconnectClient?: (clientId: string) => void;
}

export interface GatewayMigrationDeps {
  readonly version: string;
  readonly auth?: GatewayMigrationAuthLike;
  readonly relay?: GatewayMigrationRelayLike;
  readonly supervisor?: GatewayMigrationSupervisorLike;
  readonly sessions?: GatewayMigrationSessionsLike;
  readonly assistants?: GatewayMigrationAssistantsLike;
  readonly eventBus?: Pick<CanonicalEventBusService, 'latestSeq' | 'replaySince'>;
  readonly settings?: SettingsStore;
  readonly remoteHosts?: GatewayMigrationRemoteHostsLike;
  readonly accounts?: MigrationAccountsPort;
  readonly deviceName?: string;
  readonly selfHostedDirectoryUrl?: string;
  readonly now?: () => number;
  readonly runtimeGate?: MigrationRuntimeGate;
  readonly onManualHostSwitchDisabled?: () => Promise<void> | void;
  readonly serviceHooks?: ServiceCutoverHooks;
}

function requireDep<T>(value: T | undefined | null, name: string): T {
  if (value === undefined || value === null) {
    throw new Error(`missing_dependency:${name}`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectPendingQueueCommands(queue: GatewayMigrationMessageQueueLike): LegacyPendingCommandInfo[] {
  const snap = queue.snapshot();
  const pending: LegacyPendingCommandInfo[] = [];

  for (const scope of snap.scopes) {
    if (scope.itemCount <= 0) continue;
    let offset = 0;
    let pages = 0;
    while (pages < 200) {
      pages += 1;
      const page = queue.getScope(scope.scopeID, { offset, limit: 8 });
      for (const item of page.items) {
        const status = typeof item.status === 'string' ? item.status : '';
        const queueItemID = typeof item.queueItemID === 'string' ? item.queueItemID : '';
        const operationID = typeof item.operationID === 'string' ? item.operationID : undefined;
        const commandId = operationID ?? queueItemID;
        if (!commandId) continue;
        if (status === 'sending' || status === 'reconciling' || status === 'unresolved') {
          pending.push({
            sid: scope.sessionID,
            commandId,
            status: 'unknown',
          });
        } else if (status === 'queued' || status === 'retrying') {
          pending.push({
            sid: scope.sessionID,
            commandId,
            status: 'pending',
          });
        }
      }
      if (typeof page.nextOffset !== 'number' || page.nextOffset <= offset) break;
      offset = page.nextOffset;
    }
  }
  return pending;
}

function collectPendingScheduledTasks(scheduledTasks: GatewayMigrationScheduledTasksLike): LegacyPendingTaskInfo[] {
  const pending: LegacyPendingTaskInfo[] = [];
  let cursor: string | null = null;
  let pages = 0;

  while (pages < 200) {
    pages += 1;
    const page = scheduledTasks.listRuns({ limit: 200, ...(cursor ? { cursor } : {}) });
    for (const run of page.runs) {
      const rawStatus = typeof run.status === 'string' ? run.status.toLowerCase() : '';
      if (rawStatus === 'running' || rawStatus === 'pending' || rawStatus === 'queued' || rawStatus === 'needs_review') {
        const taskId =
          (typeof run.taskId === 'string' && run.taskId) ||
          (typeof run.task_id === 'string' && run.task_id) ||
          (typeof run.id === 'string' && run.id) ||
          (typeof run.runId === 'string' && run.runId) ||
          'unknown-task';
        const runId =
          (typeof run.runId === 'string' && run.runId) ||
          (typeof run.run_id === 'string' && run.run_id) ||
          (typeof run.id === 'string' && run.id) ||
          undefined;
        pending.push({
          taskId,
          ...(runId ? { runId } : {}),
          kind: 'scheduled',
          state: rawStatus === 'running' ? 'running' : rawStatus === 'needs_review' ? 'needs_review' : 'pending',
          ...(typeof run.projectId === 'string' ? { projectId: run.projectId } : {}),
          ...(typeof run.sessionId === 'string' ? { sid: run.sessionId } : {}),
        });
      }
    }
    if (!page.nextCursor || page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }
  return pending;
}

function extractSessionFieldNumber(raw: Record<string, unknown>, key: string): number | undefined {
  const time = isRecord(raw.time) ? raw.time : undefined;
  const val = time?.[key] ?? raw[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function mapRawToBaselineItem(raw: Record<string, unknown>, sortOrder: number): LegacyBaselineSessionItem | null {
  const id = typeof raw.id === 'string' ? raw.id : typeof raw.sessionID === 'string' ? raw.sessionID : '';
  if (!id) return null;
  const location = isRecord(raw.location) ? raw.location : undefined;
  const workspace =
    (typeof raw.projectID === 'string' && raw.projectID) ||
    (typeof location?.directory === 'string' && location.directory) ||
    (typeof raw.directory === 'string' && raw.directory) ||
    undefined;
  const created = extractSessionFieldNumber(raw, 'created');
  const updated = extractSessionFieldNumber(raw, 'updated');
  const archived = extractSessionFieldNumber(raw, 'archived') ?? 0;
  const activityUpdatedAt = Math.max(updated ?? 0, created ?? 0) || undefined;
  return {
    nativeSessionId: id,
    ...(workspace ? { nativeWorkspaceId: workspace } : {}),
    ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
    archivedAt: archived,
    ...(activityUpdatedAt !== undefined ? { activityUpdatedAt } : {}),
    ...(typeof raw.contentRevision === 'number' ? { contentRevision: raw.contentRevision } : {}),
    sortOrder,
  };
}

/**
 * Builds production `MigrationOptions` backed by real Gateway services (`server.ts` + `workspaceReg`).
 * Every operation fails closed when its owning dependency is absent; no stubbed/fake success is ever returned.
 */
export function createGatewayMigrationOptions(deps: GatewayMigrationDeps): MigrationOptions {
  const now = deps.now ?? Date.now;
  const getHubId = (): string => requireDep(deps.remoteHosts, 'remoteHosts').hubId;

  const inventorySource: LegacyInventorySource = {
    runtimeVersion: deps.version,
    listInstances: async () => {
      const remoteHosts = requireDep(deps.remoteHosts, 'remoteHosts');
      const relay = requireDep(deps.relay, 'relay');
      const relayStatus = await relay.getStatus();
      const listed = await remoteHosts.list();
      return [
        {
          instanceId: remoteHosts.hubId,
          hostId: 'self',
          kind: 'gateway',
          version: deps.version,
          label: typeof relayStatus.serverId === 'string' ? relayStatus.serverId : undefined,
        },
        ...(listed.hosts ?? []).map((h) => ({
          instanceId: h.instanceId ?? h.id,
          hostId: h.id,
          kind: 'remote-host',
          label: h.name,
        })),
      ];
    },
    listTenants: async () => {
      const supervisor = requireDep(deps.supervisor, 'supervisor');
      const instances = await Effect.runPromise(supervisor.listInstances());
      return instances.map((inst) => ({
        runtimeId: inst.id,
        kind: inst.driverKind,
      }));
    },
    listSshHosts: async () => {
      const remoteHosts = requireDep(deps.remoteHosts, 'remoteHosts');
      const listed = await remoteHosts.list();
      return (listed.hosts ?? []).map((h) => ({
        hostId: h.id,
        label: h.name,
        instanceId: h.instanceId,
      }));
    },
    listPairings: async () => {
      const auth = requireDep(deps.auth, 'auth');
      const [pending, clients] = await Promise.all([auth.pairing.listPending(), auth.clients.list()]);
      const rows: LegacyPairingInfo[] = [
        ...pending.map((p) => ({
          pairingId: p.id,
          label: p.label,
          usesRelay: p.usesRelay,
          active: true,
          authMethod: 'pairing',
        })),
        ...clients.map((c) => ({
          clientId: c.id,
          pairingId: c.pairingId ?? undefined,
          label: c.label,
          deviceName: c.deviceName ?? undefined,
          usesRelay: c.usesRelay,
          active: isClientActive(c),
          authMethod: c.authMethod ?? undefined,
        })),
      ];
      return rows;
    },
    listProjects: async () => {
      const settings = requireDep(deps.settings, 'settings');
      const remoteHosts = requireDep(deps.remoteHosts, 'remoteHosts');
      const hubId = remoteHosts.hubId;
      const saved = await settings.read();
      const locals: LegacyProjectInfo[] = localProjects(saved).map((p) => ({
        legacyHubId: hubId,
        legacyHostId: 'self',
        legacyProjectId: p.id,
        name: typeof p.label === 'string' && p.label.trim() ? p.label.trim() : undefined,
        localDirectory: p.path,
        nativeWorkspaceId: p.path,
        gatewayId: hubId,
      }));
      const remotes: LegacyProjectInfo[] = remoteHosts.projects().map((p) => ({
        legacyHubId: hubId,
        legacyHostId: p.hostId,
        legacyProjectId: p.remoteProjectId || p.id,
        name: p.label,
        localDirectory: p.path,
        nativeWorkspaceId: p.remoteProjectId || p.path,
        gatewayId: p.instanceId,
      }));
      return [...locals, ...remotes];
    },
    listSessions: async () => {
      const sessions = requireDep(deps.sessions, 'sessions');
      const hubId = getHubId();
      const seen = new Map<string, LegacySessionInfo>();

      const snap = sessions.index.snapshot();
      const rawDirs = Array.isArray(snap.directories) ? snap.directories : [];
      for (const entry of rawDirs) {
        if (!isRecord(entry) || typeof entry.directory !== 'string' || !Array.isArray(entry.sessions)) continue;
        const dirPath = entry.directory;
        for (const raw of entry.sessions) {
          if (!isRecord(raw)) continue;
          const id = typeof raw.id === 'string' ? raw.id : '';
          if (!id) continue;
          seen.set(id, {
            legacyHubId: hubId,
            legacyHostId: 'self',
            legacySessionId: id,
            nativeSessionId: id,
            nativeWorkspaceId: (typeof raw.projectID === 'string' && raw.projectID) || dirPath,
            localDirectory: dirPath,
            gatewayId: hubId,
            title: typeof raw.title === 'string' ? raw.title : undefined,
            archivedAt: extractSessionFieldNumber(raw, 'archived'),
            createdAt: extractSessionFieldNumber(raw, 'created'),
            updatedAt: extractSessionFieldNumber(raw, 'updated'),
          });
        }
      }

      // Include archived pages as well so >20 / archived sessions are captured in read-only inventory
      let cursor: string | null = null;
      let pages = 0;
      while (pages < 100) {
        pages += 1;
        const page = await sessions.index.archivePage(cursor, false);
        const rows = Array.isArray(page.data)
          ? page.data
          : Array.isArray(page.items)
            ? page.items
            : Array.isArray(page.sessions)
              ? page.sessions
              : [];
        for (const raw of rows) {
          if (!isRecord(raw)) continue;
          const id = typeof raw.id === 'string' ? raw.id : '';
          if (!id || seen.has(id)) continue;
          const dir = typeof raw.directory === 'string' ? raw.directory : undefined;
          seen.set(id, {
            legacyHubId: hubId,
            legacyHostId: 'self',
            legacySessionId: id,
            nativeSessionId: id,
            nativeWorkspaceId: (typeof raw.projectID === 'string' && raw.projectID) || dir,
            localDirectory: dir,
            gatewayId: hubId,
            title: typeof raw.title === 'string' ? raw.title : undefined,
            archivedAt: extractSessionFieldNumber(raw, 'archived') ?? 1,
            createdAt: extractSessionFieldNumber(raw, 'created'),
            updatedAt: extractSessionFieldNumber(raw, 'updated'),
          });
        }
        const cursorObj = isRecord(page.cursor) ? page.cursor : undefined;
        const nextCursor =
          typeof cursorObj?.next === 'string' && cursorObj.next
            ? cursorObj.next
            : typeof page.nextCursor === 'string' && page.nextCursor
              ? page.nextCursor
              : null;
        if (!nextCursor || nextCursor === cursor) break;
        cursor = nextCursor;
      }

      return [...seen.values()];
    },
    listPendingTasks: async () => {
      const assistants = requireDep(deps.assistants, 'assistants');
      return collectPendingScheduledTasks(assistants.scheduledTasks);
    },
    listPendingCommands: async () => {
      const sessions = requireDep(deps.sessions, 'sessions');
      return collectPendingQueueCommands(sessions.messageQueue.queue);
    },
  };

  const pendingGuard: MigrationPendingGuard = {
    inspectLegacyCommands: async () => {
      const sessions = requireDep(deps.sessions, 'sessions');
      return collectPendingQueueCommands(sessions.messageQueue.queue);
    },
    inspectPendingTasks: async () => {
      const assistants = requireDep(deps.assistants, 'assistants');
      return collectPendingScheduledTasks(assistants.scheduledTasks);
    },
  };

  const legacyPages = {
    captureCutpoint: async () => {
      const eventBus = requireDep(deps.eventBus, 'eventBus');
      const eventSeq = await Effect.runPromise(eventBus.latestSeq());
      return { eventSeq, capturedAt: now() };
    },
    catchUpEvents: async (afterSeq: number): Promise<readonly CatalogSourceEvent[]> => {
      const eventBus = requireDep(deps.eventBus, 'eventBus');
      const replayed = await Effect.runPromise(eventBus.replaySince(afterSeq));
      return replayed.map((ev: CanonicalEvent) => ({
        seq: ev.seq,
        type: ev.type,
        timestamp: ev.timestamp,
        sessionId: ev.sessionId,
        directory: ev.directory,
        properties: ev.properties,
      }));
    },
    listPage: async ({ cursor, limit }: { readonly sourceInstance: string; readonly cursor: string | null; readonly limit: number }) => {
      const sessions = requireDep(deps.sessions, 'sessions');
      const upstream = sessions.upstream;
      const base = upstream.apiBaseUrl() ?? 'http://opencode.internal';
      const url = new URL('/api/session', base);
      url.searchParams.set('limit', String(limit));
      if (cursor && !cursor.startsWith('offset:')) {
        url.searchParams.set('cursor', cursor);
      }

      const res = await upstream.fetch(url.toString(), { method: 'GET', headers: { Accept: 'application/json' } });
      if (!res.ok) {
        throw new Error(`legacy_session_upstream_failed:${res.status}`);
      }
      const parsed = (await res.json()) as unknown;

      if (Array.isArray(parsed)) {
        const offset = cursor?.startsWith('offset:') ? Math.max(0, Number(cursor.slice('offset:'.length)) || 0) : 0;
        const slice = parsed.slice(offset, offset + limit);
        const items = slice
          .map((raw, idx) => (isRecord(raw) ? mapRawToBaselineItem(raw, offset + idx) : null))
          .filter((item): item is LegacyBaselineSessionItem => item !== null);
        const nextOffset = offset + slice.length;
        return {
          items,
          nextCursor: nextOffset < parsed.length ? `offset:${nextOffset}` : null,
        };
      }

      if (isRecord(parsed)) {
        const rawItems = Array.isArray(parsed.data)
          ? parsed.data
          : Array.isArray(parsed.items)
            ? parsed.items
            : Array.isArray(parsed.sessions)
              ? parsed.sessions
              : [];
        const items = rawItems
          .map((raw, idx) => (isRecord(raw) ? mapRawToBaselineItem(raw, idx) : null))
          .filter((item): item is LegacyBaselineSessionItem => item !== null);
        const nextCursor =
          typeof parsed.nextCursor === 'string' && parsed.nextCursor
            ? parsed.nextCursor
            : typeof parsed.next === 'string' && parsed.next
              ? parsed.next
              : null;
        return {
          items,
          nextCursor,
          ...(parsed.truncated === true ? { truncated: true } : {}),
        };
      }

      throw new Error('legacy_session_upstream_invalid_payload');
    },
  };

  const persistCutoverPatch = async (
    service: SwarmCutoverService,
    patch: Record<string, unknown>,
  ): Promise<void> => {
    const settings = requireDep(deps.settings, 'settings');
    await settings.persist((current: Settings) => {
      const prevRoot = isRecord(current.swarmCutover) ? current.swarmCutover : {};
      const prevServices = isRecord(prevRoot.services) ? prevRoot.services : {};
      const prevSvc = isRecord(prevServices[service]) ? prevServices[service] : {};
      return {
        swarmCutover: {
          ...prevRoot,
          services: {
            ...prevServices,
            [service]: {
              ...prevSvc,
              ...patch,
              updatedAt: now(),
            },
          },
        },
      };
    });
  };

  // Wire real path-switching hooks backed by MigrationRuntimeGate (enforced by server.ts post-auth guard
  // + swarm/permissions.ts cross-device gate) and/or explicit host hooks.
  // Never fabricate fake settings-only cutover hooks, never globally pause local MessageQueue,
  // and never permanently disable local question auto-delegation!
  const gate = deps.runtimeGate;
  const serviceHooks: ServiceCutoverHooks = {
    ...(gate || deps.serviceHooks?.switchReadPath
      ? {
          switchReadPath: async (service, target, ctx) => {
            await deps.serviceHooks?.switchReadPath?.(service, target, ctx);
            if (gate) {
              gate.setReadPath(service, target, ctx.entryMode);
              await gate.syncSettings();
            } else if (deps.settings) {
              await persistCutoverPatch(service, { readPath: target, entryMode: ctx.entryMode });
            }
          },
        }
      : {}),
    ...(gate || deps.serviceHooks?.freezeLegacyIngress
      ? {
          freezeLegacyIngress: async (service, ctx) => {
            await deps.serviceHooks?.freezeLegacyIngress?.(service, ctx);
            if (gate) {
              gate.setWritePath(service, 'frozen', undefined, ctx.entryMode);
              await gate.syncSettings();
            } else if (deps.settings) {
              await persistCutoverPatch(service, { writePath: 'frozen', entryMode: ctx.entryMode });
            }
          },
        }
      : {}),
    ...(gate || deps.serviceHooks?.restoreLegacyIngress
      ? {
          restoreLegacyIngress: async (service, ctx) => {
            await deps.serviceHooks?.restoreLegacyIngress?.(service, ctx);
            if (gate) {
              gate.setWritePath(service, 'legacy', undefined, ctx.entryMode);
              await gate.syncSettings();
            } else if (deps.settings) {
              await persistCutoverPatch(service, { writePath: 'legacy', entryMode: ctx.entryMode });
            }
          },
        }
      : {}),
    ...(gate || deps.serviceHooks?.activateSwarmIngress
      ? {
          activateSwarmIngress: async (service, generation, ctx) => {
            await deps.serviceHooks?.activateSwarmIngress?.(service, generation, ctx);
            if (gate) {
              gate.setWritePath(service, 'swarm', generation, ctx.entryMode);
              await gate.syncSettings();
            } else if (deps.settings) {
              await persistCutoverPatch(service, {
                readPath: 'swarm',
                writePath: 'swarm',
                generation,
                entryMode: ctx.entryMode,
                activatedAt: now(),
              });
            }
          },
        }
      : {}),
    ...(gate || deps.serviceHooks?.rollbackSwarmIngress
      ? {
          rollbackSwarmIngress: async (service, generation, ctx) => {
            // Stop cross-device Swarm writer FIRST (and abort active peer leases) before any side-effect hook!
            if (gate) {
              gate.setWritePath(service, 'frozen', generation, ctx.entryMode);
            }
            await deps.serviceHooks?.rollbackSwarmIngress?.(service, generation, ctx);
            if (gate) {
              await gate.syncSettings();
            } else if (deps.settings) {
              await persistCutoverPatch(service, {
                writePath: 'frozen',
                rolledBackGeneration: generation,
                entryMode: ctx.entryMode,
              });
            }
          },
        }
      : {}),
    ...(deps.serviceHooks?.verifySwarmEntry
      ? {
          verifySwarmEntry: (entryMode: MigrationEntryMode, ctx) =>
            deps.serviceHooks!.verifySwarmEntry!(entryMode, ctx),
        }
      : {}),
  };

  const legacyNetworkControl: LegacyNetworkControl = {
    listLegacyPairings: () => inventorySource.listPairings!(),
    cancelPendingPairings: async () => {
      const auth = requireDep(deps.auth, 'auth');
      const pending = await auth.pairing.listPending();
      const cancelledIds: string[] = [];
      for (const p of pending) {
        const res = await auth.pairing.cancel(p.id);
        if (res.cancelled) cancelledIds.push(p.id);
      }
      return { cancelledIds };
    },
    revokeLegacyClients: async (targetClientIds?: readonly string[]) => {
      const auth = requireDep(deps.auth, 'auth');
      const clients = await auth.clients.list();
      const allowedSet = targetClientIds && targetClientIds.length > 0 ? new Set(targetClientIds) : null;
      const revokedIds: string[] = [];
      for (const c of clients) {
        // Strictly target active legacy pairing / relay clients only; never revoke local desktop or managed SSH tokens!
        const isLegacyPairingOrRelay = c.usesRelay === true || c.authMethod === 'pairing';
        if (!isClientActive(c) || !isLegacyPairingOrRelay) continue;
        if (allowedSet && !allowedSet.has(c.id)) continue;
        const res = await auth.clients.revoke(c.id);
        if (res.revoked) {
          revokedIds.push(c.id);
          deps.remoteHosts?.disconnectClient?.(c.id);
        }
      }
      return { revokedIds };
    },
    disableLegacyRelay: async () => {
      const relay = requireDep(deps.relay, 'relay');
      const settings = requireDep(deps.settings, 'settings');
      if (relay.isHostAllowed()) {
        await relay.disable();
      } else {
        relay.stop();
        await settings.persist((current) => {
          const prev = isRecord(current.privateRelay) ? current.privateRelay : {};
          return { privateRelay: { ...prev, enabled: false } };
        });
      }
      const status = await relay.getStatus();
      const disabled = status.enabled !== true;
      return { disabled, preservePush: true };
    },
    // Expose disableManualHostSwitch when backed by real runtimeGate enforcement or explicit host hook.
    // NEVER call remoteHosts.close() — remoteHosts serves SSH, Fleet, and local/remote workflows!
    ...(gate || deps.onManualHostSwitchDisabled
      ? {
          disableManualHostSwitch: async () => {
            await deps.onManualHostSwitchDisabled?.();
            if (gate) {
              gate.setManualHostSwitchDisabled(true);
              await gate.syncSettings();
            } else if (deps.settings) {
              await deps.settings.persist({ swarmLegacyManualHostSwitchDisabled: true });
            }
            return { disabled: true };
          },
        }
      : {}),
    ...(gate
      ? {
          markLegacyNetworkRetired: async () => {
            gate.setLegacyNetworkRetired(true);
            await gate.syncSettings();
          },
        }
      : {}),
  };

  return {
    sourceInstance: deps.remoteHosts?.hubId,
    gatewayId: deps.remoteHosts?.hubId,
    deviceName: deps.deviceName,
    runtimeVersion: deps.version,
    now,
    inventorySource,
    legacyPages,
    pendingGuard,
    serviceHooks,
    legacyNetworkControl,
    ...(gate ? { runtimeGate: gate } : {}),
    ...(deps.accounts ? { accounts: deps.accounts } : {}),
    ...(deps.selfHostedDirectoryUrl ? { selfHostedDirectoryUrl: deps.selfHostedDirectoryUrl } : {}),
  };
}
