import { host } from 'nsh';
import { locationSessionKey } from '../ui/src/lib/remote-projects/location';
import type { RemoteHost, RemoteProject } from '../ui/src/lib/remote-projects/types';
import {
  messageFrom,
  nameOf,
  record,
  text,
  type ChatTarget,
  type Message,
  type Project,
  type RemoteProjectDraftTarget,
  type Row,
  type Session,
} from './model';
import { remoteProjectDraft, type RemoteProjectEntry } from './projects-remote-catalog';
import { native } from './runtime';
import { runtimeScopeFrom, sameRuntimeScope, type RemoteRuntimeTarget, type RuntimeScope } from './runtime-scope';
import {
  buildVerifiedDeviceNameMap,
  hasMultipleSourceDevices,
  normalizeSourceDeviceName,
  resolveVerifiedSourceDeviceName,
  type SessionSourceDisplayContext,
} from './session-source-device';
import {
  remoteSessionEntityKey,
  remoteSessionLocationIdentity,
  type RemoteProjectSourceInput,
  type RemoteTaskSourceInput,
} from './desktop-sidebar-model';
import type {
  RemoteHostStatusDisplay,
  RemoteSidebarSessionRow,
  RemoteSidebarStatusProjection,
} from './desktop-sidebar-remote';
import { createGatewaySwarmBridge, parseSwarmStatus } from './swarm-bridge';
import { checkScopeCoverage, mergeScopeVectors } from './swarm-vector';
import type {
  SwarmCatalogCollection,
  SwarmCatalogSessionRow,
  SwarmScopeVectors,
  SwarmServingInstance,
  SwarmStatus,
} from './swarm-types';

export type SwarmSessionReceiptStatus = 'accepted' | 'completed' | 'pending' | 'rejected' | 'unknown';

/** Reserved RemoteRuntimeTarget.hubId marking a cross-device Yuri Swarm session/project. */
export const SWARM_REMOTE_HUB_ID = '__yuri_swarm__';

export type GatewayRequestFn = (path: string, method?: string, body?: unknown) => Promise<unknown>;

export type SwarmCatalogLocationRow = Readonly<{
  locationId: string;
  spaceId: string;
  projectId: string;
  instance: Readonly<{
    deviceId: string;
    gatewayId: string;
    runtimeId: string;
  }>;
  sourceDeviceName?: string;
  workspaceRef: string;
  checkoutRef?: string;
  label?: string;
  createdAt: number;
  updatedAt: number;
}>;

export type SwarmCatalogProjectRow = Readonly<{
  projectId: string;
  spaceId: string;
  name: string;
  iconRef?: string;
  color?: string;
  locationIds: readonly string[];
  locations: readonly SwarmCatalogLocationRow[];
  createdAt: number;
  updatedAt: number;
  archivedAt: number;
  revision: number;
  anchor: string;
}>;

export type SwarmStatusSnapshot = Readonly<{
  status: SwarmStatus;
  verifiedDeviceNames: ReadonlyMap<string, string>;
  sourceDeviceContext?: SessionSourceDisplayContext;
  /** True when `GET /api/yuri/swarm/status` threw (HTTP/network/timeout error) rather than returning an authoritative status payload. */
  fetchFailed?: boolean;
}>;

export type SwarmCatalogSnapshot = Readonly<{
  active: boolean;
  revision: number;
  complete: boolean;
  missingScopes: readonly string[];
  coverage: SwarmScopeVectors;
  projects: readonly SwarmCatalogProjectRow[];
  sessions: readonly SwarmCatalogSessionRow[];
  tasks: readonly SwarmCatalogSessionRow[];
  error?: string;
}>;

export const EMPTY_SWARM_CATALOG_SNAPSHOT: SwarmCatalogSnapshot = Object.freeze({
  active: false,
  revision: 0,
  complete: true,
  missingScopes: Object.freeze([]),
  coverage: Object.freeze({}),
  projects: Object.freeze([]),
  sessions: Object.freeze([]),
  tasks: Object.freeze([]),
});

export type SwarmSessionLiveState = Readonly<{
  title?: string;
  nextPrompt?: string;
  children?: readonly Row[];
  shells?: readonly Row[];
  selection?: Row;
  status: 'idle' | 'running' | 'waiting_input' | 'waiting_approval' | 'queued' | 'error' | 'unknown';
  pendingPermissions?: readonly Row[];
  pendingQuestions?: readonly Row[];
  queueDepth?: number;
  inbox?: readonly Row[];
  updatedAt?: number;
}>;

export type SwarmSessionOpenResult = Readonly<{
  commands?: readonly Row[];
  sid: string;
  messages: readonly Message[];
  pageDigest?: string;
  replicaSeal?: string;
  unchanged: boolean;
  next: string | null;
  writerEpoch: number;
  contentRevision: number;
  eventCut: number | null;
  liveState?: SwarmSessionLiveState;
  readOnly: boolean;
  executionAvailable?: boolean;
  bodyCoverage?: Readonly<{
    writerEpoch: number;
    coveredThroughTurn?: string;
    targetTurn?: string;
    missingBefore?: string | null;
    complete: boolean;
    waiting: boolean;
  }>;
  sourceDeviceName?: string;
  servingInstance?: SwarmServingInstance;
}>;

export type SwarmSessionCommandKind =
  | 'selection'
  | 'prompt'
  | 'steer'
  | 'queue'
  | 'cancel'
  | 'approval'
  | 'question'
  | 'create';

export type SwarmSessionCommandResult = Readonly<{
  status: 'admitted' | 'duplicate' | 'conflict' | 'pending' | 'rejected' | 'unknown';
  nativeInputId?: string;
  receipt?: Readonly<Record<string, unknown>>;
  errorCode?: string;
  errorMessage?: string;
  reconciled?: boolean;
}>;

export type SwarmCatalogWatchFrame =
  | Readonly<{ event: 'ready'; revision: number; coverage: SwarmScopeVectors }>
  | Readonly<{ event: 'changed'; scope: string; revision: number; keys: readonly string[]; vector: Readonly<Record<string, number>> }>
  | Readonly<{ event: 'resync_required'; reason: string; sinceRevision?: number; currentRevision?: number }>;

export type SwarmSessionWatchFrame =
  | Readonly<{ event: 'ready'; sid: string; writerEpoch: number; eventCut: number; nextPrompt?: string }>
  | Readonly<{ event: 'snapshot'; sid: string; writerEpoch: number; messages: readonly Message[]; contentRevision: number }>
  | Readonly<{
      event: 'session_event';
      sid: string;
      writerEpoch: number;
      source: string;
      seq: number;
      type: string;
      timestamp: number;
      properties: Row;
    }>
  | Readonly<{
      event: 'tail_resync';
      sid: string;
      writerEpoch: number;
      afterEvent?: number;
      earliestSeq?: number;
      eventCut?: number | null;
      reason: string;
    }>
  | Readonly<{
      event: 'epoch_changed';
      sid: string;
      previousEpoch?: number;
      currentEpoch: number | null;
      liveState?: SwarmSessionLiveState;
    }>
  | Readonly<{ event: 'error'; code: string; message: string; liveState?: SwarmSessionLiveState }>;

export type SwarmProjectLocationMeta = Readonly<{
  projectId: string;
  locationId?: string;
  deviceId: string;
  gatewayId: string;
  runtimeId: string;
  workspaceRef: string;
  sourceDeviceName?: string;
}>;

export type SwarmDesktopProjection = Readonly<{
  sourceDeviceContext?: SessionSourceDisplayContext;
  sourceDeviceNameByLocalSessionId: ReadonlyMap<string, string>;
  remoteProjects: readonly RemoteProjectSourceInput[];
  remoteProjectById: ReadonlyMap<string, RemoteProjectSourceInput>;
  locationByRemoteProjectId: ReadonlyMap<string, SwarmProjectLocationMeta>;
  remoteTasks: readonly RemoteTaskSourceInput[];
  statusProjection: RemoteSidebarStatusProjection;
}>;

export const EMPTY_SWARM_STATUS_PROJECTION: RemoteSidebarStatusProjection = Object.freeze({
  runningEntityKeys: new Set<string>(),
  unreadEntityKeys: new Set<string>(),
  pinnedEntityKeys: new Set<string>(),
  runStartEntries: Object.freeze([]),
});

export const EMPTY_SWARM_DESKTOP_PROJECTION: SwarmDesktopProjection = Object.freeze({
  sourceDeviceContext: undefined,
  sourceDeviceNameByLocalSessionId: new Map<string, string>(),
  remoteProjects: Object.freeze([]),
  remoteProjectById: new Map<string, RemoteProjectSourceInput>(),
  locationByRemoteProjectId: new Map<string, SwarmProjectLocationMeta>(),
  remoteTasks: Object.freeze([]),
  statusProjection: EMPTY_SWARM_STATUS_PROJECTION,
});

export function isSwarmRemoteTarget(remote?: RemoteRuntimeTarget | null): boolean {
  return Boolean(remote && remote.hubId === SWARM_REMOTE_HUB_ID);
}

export function isSwarmChatTarget(
  target?: ChatTarget | null,
): target is Extract<ChatTarget, { kind: 'session' }> & { remote: RemoteRuntimeTarget } {
  return Boolean(target && target.kind === 'session' && isSwarmRemoteTarget(target.remote));
}

export function swarmAccountScopeKey(
  identity?: { issuerId?: string; accountId?: string; networkId?: string } | null,
): string {
  const issuerId = identity?.issuerId?.trim() ?? '';
  const accountId = identity?.accountId?.trim() ?? '';
  const networkId = identity?.networkId?.trim() ?? '';
  if (!issuerId && !accountId && !networkId) return '';
  return `${encodeURIComponent(issuerId)}:${encodeURIComponent(accountId)}:${encodeURIComponent(networkId)}`;
}

export function buildSwarmDraftHostKey(input: {
  connectionId: string;
  accountScope?: string | null;
  deviceId: string;
  instanceId: string;
}): string {
  const conn = encodeURIComponent(input.connectionId.trim() || 'local');
  const account = input.accountScope?.trim() || 'unscoped';
  const dev = encodeURIComponent(input.deviceId.trim());
  const inst = encodeURIComponent(input.instanceId.trim());
  return `swarm:${conn}:${account}:${dev}:${inst}`;
}

export function encodeSwarmScopeGeneration(
  runtimeId: string,
  writerEpoch?: number,
  locationId?: string,
  accountScope?: string,
): string {
  const cleanRuntime = runtimeId.trim() || 'default';
  const base =
    typeof writerEpoch === 'number' && Number.isSafeInteger(writerEpoch) && writerEpoch > 0
      ? `swarm:${cleanRuntime}:e${writerEpoch}`
      : `swarm:${cleanRuntime}`;
  const cleanLocation = locationId?.trim();
  const withLocation = cleanLocation ? `${base}@${encodeURIComponent(cleanLocation)}` : base;
  const cleanAccount = accountScope?.trim();
  return cleanAccount ? `${withLocation}#${encodeURIComponent(cleanAccount)}` : withLocation;
}

export function parseSwarmScopeGeneration(
  scopeGeneration?: string | null,
): { runtimeId: string; writerEpoch?: number; locationId?: string; accountScope?: string } {
  const raw = typeof scopeGeneration === 'string' ? scopeGeneration.trim() : '';
  if (!raw.startsWith('swarm:')) return { runtimeId: 'default' };
  const withoutPrefix = raw.slice('swarm:'.length);
  const hashIdx = withoutPrefix.lastIndexOf('#');
  const beforeHash = hashIdx >= 0 ? withoutPrefix.slice(0, hashIdx) : withoutPrefix;
  let accountScope: string | undefined;
  if (hashIdx >= 0) {
    const encodedAcc = withoutPrefix.slice(hashIdx + 1);
    if (encodedAcc) {
      try {
        accountScope = decodeURIComponent(encodedAcc);
      } catch {
        accountScope = encodedAcc;
      }
    }
  }
  const atIdx = beforeHash.lastIndexOf('@');
  const core = atIdx >= 0 ? beforeHash.slice(0, atIdx) : beforeHash;
  let locationId: string | undefined;
  if (atIdx >= 0) {
    const encodedLoc = beforeHash.slice(atIdx + 1);
    if (encodedLoc) {
      try {
        locationId = decodeURIComponent(encodedLoc);
      } catch {
        locationId = encodedLoc;
      }
    }
  }
  const match = /^(.*):e(\d+)$/.exec(core);
  if (match) {
    const epoch = Number(match[2]);
    return {
      runtimeId: match[1] || 'default',
      ...(Number.isSafeInteger(epoch) && epoch > 0 ? { writerEpoch: epoch } : {}),
      ...(locationId ? { locationId } : {}),
      ...(accountScope ? { accountScope } : {}),
    };
  }
  return {
    runtimeId: core || 'default',
    ...(locationId ? { locationId } : {}),
    ...(accountScope ? { accountScope } : {}),
  };
}

export function buildSwarmProjectDraftTarget(
  source: RemoteProjectSourceInput,
  location?: SwarmProjectLocationMeta,
): RemoteProjectDraftTarget {
  const { entry } = source;
  const parsedScope = parseSwarmScopeGeneration(entry.target?.scopeGeneration);
  const runtimeId = location?.runtimeId || parsedScope.runtimeId;
  const locationId = location?.locationId || parsedScope.locationId;
  const remoteTarget: RemoteRuntimeTarget = {
    hubId: SWARM_REMOTE_HUB_ID,
    hostId: location?.deviceId || entry.target?.hostId || entry.project.hostId,
    instanceId: location?.gatewayId || entry.target?.instanceId || entry.host?.instanceId || entry.project.hostId,
    scopeGeneration: encodeSwarmScopeGeneration(runtimeId, undefined, locationId, parsedScope.accountScope),
  };
  const hostLabel = location?.sourceDeviceName || source.hostName || entry.host?.name || '';
  const directory = location?.workspaceRef || entry.project.path;
  return {
    ...remoteProjectDraft(entry.project, remoteTarget, hostLabel, directory),
    hubProjectId: location?.projectId || entry.project.remoteProjectId,
  };
}

export function resolveSwarmSessionSid(target: ChatTarget): string | null {
  if (!isSwarmChatTarget(target)) return null;
  const sid = target.id.trim();
  return sid || null;
}

function resolveSwarmHostStatus(online: boolean, canInteract: boolean): RemoteHostStatusDisplay {
  if (online) {
    return {
      state: 'connected',
      tone: 'online',
      labelKey: 'remoteProjects.state.connected',
      online: true,
      unauthorized: false,
      unavailable: false,
      canRetry: false,
    };
  }
  if (canInteract) {
    return {
      state: 'offline',
      tone: 'warning',
      labelKey: 'remoteProjects.state.offline',
      online: false,
      unauthorized: false,
      unavailable: false,
      canRetry: true,
    };
  }
  return {
    state: 'offline',
    tone: 'offline',
    labelKey: 'remoteProjects.state.offline',
    online: false,
    unauthorized: false,
    unavailable: true,
    canRetry: true,
  };
}

export function buildSwarmSessionChatTarget(input: {
  entry: RemoteProjectEntry;
  row: RemoteSidebarSessionRow;
}): Extract<ChatTarget, { kind: 'session' }> {
  const { entry, row } = input;
  const baseTarget: RemoteRuntimeTarget = entry.target ?? {
    hubId: SWARM_REMOTE_HUB_ID,
    hostId: entry.project.hostId,
    instanceId: entry.host?.instanceId ?? entry.project.hostId,
  };
  const parsedScope = parseSwarmScopeGeneration(baseTarget.scopeGeneration);
  const effectiveEpoch =
    typeof row.swarmWriterEpoch === 'number' && Number.isSafeInteger(row.swarmWriterEpoch) && row.swarmWriterEpoch > 0
      ? row.swarmWriterEpoch
      : parsedScope.writerEpoch;
  const remoteTarget: RemoteRuntimeTarget =
    effectiveEpoch !== undefined && effectiveEpoch !== parsedScope.writerEpoch
      ? {
          ...baseTarget,
          scopeGeneration: encodeSwarmScopeGeneration(
            parsedScope.runtimeId,
            effectiveEpoch,
            parsedScope.locationId,
            parsedScope.accountScope,
          ),
        }
      : baseTarget;
  const hostLabel = entry.host?.name ?? entry.project.hostId;
  const remoteProject: RemoteProjectDraftTarget = {
    ...remoteProjectDraft(entry.project, remoteTarget, hostLabel, row.directory),
    hubProjectId: entry.project.remoteProjectId,
  };
  return {
    kind: 'session',
    id: row.id,
    title: row.title || remoteProject.project.name,
    directory: row.directory,
    remote: remoteTarget,
    remoteProject,
  };
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function optionalFinitePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export async function readGatewaySwarmStatus(request: GatewayRequestFn): Promise<SwarmStatusSnapshot> {
  let raw: unknown;
  try {
    raw = await request('/api/yuri/swarm/status', 'GET');
  } catch {
    return {
      status: {
        available: false,
        connected: false,
        devices: [],
        reason: 'gateway_unreachable',
        vpnFree: true,
      },
      verifiedDeviceNames: new Map(),
      sourceDeviceContext: undefined,
      fetchFailed: true,
    };
  }
  const status = parseSwarmStatus(raw);
  const verifiedDeviceNames = buildVerifiedDeviceNameMap(
    status.devices.map(d => ({
      deviceId: d.deviceId,
      name: d.name === d.deviceId ? '' : d.name,
      online: d.online,
    })),
  );
  if (!status.available || !status.connected) {
    return { status, verifiedDeviceNames, sourceDeviceContext: undefined, fetchFailed: false };
  }
  const localDeviceId = status.self?.deviceId;
  const localDeviceName = localDeviceId ? verifiedDeviceNames.get(localDeviceId) : undefined;
  return {
    status,
    verifiedDeviceNames,
    sourceDeviceContext: {
      ...(localDeviceId ? { localDeviceId } : {}),
      ...(localDeviceName ? { localDeviceName } : {}),
    },
    fetchFailed: false,
  };
}

function parseLocationRow(raw: unknown, verifiedDeviceNames?: ReadonlyMap<string, string>): SwarmCatalogLocationRow | null {
  const r = record(raw);
  const locationId = text(r.locationId).trim();
  const projectId = text(r.projectId).trim();
  const workspaceRef = text(r.workspaceRef).trim();
  const inst = record(r.instance);
  const deviceId = text(inst.deviceId).trim();
  const gatewayId = text(inst.gatewayId).trim();
  const runtimeId = text(inst.runtimeId).trim() || 'default';
  if (!locationId || !projectId || !deviceId || !gatewayId) return null;
  const sourceDeviceName = resolveVerifiedSourceDeviceName({
    sourceDeviceName: text(r.sourceDeviceName) || undefined,
    sourceDeviceId: deviceId,
    verifiedDeviceNames,
  });
  return {
    locationId,
    spaceId: text(r.spaceId),
    projectId,
    instance: { deviceId, gatewayId, runtimeId },
    ...(sourceDeviceName ? { sourceDeviceName } : {}),
    workspaceRef: workspaceRef || projectId,
    ...(text(r.checkoutRef).trim() ? { checkoutRef: text(r.checkoutRef).trim() } : {}),
    ...(text(r.label).trim() ? { label: text(r.label).trim() } : {}),
    createdAt: finiteNumber(r.createdAt),
    updatedAt: finiteNumber(r.updatedAt),
  };
}

function parseProjectRow(raw: unknown, verifiedDeviceNames?: ReadonlyMap<string, string>): SwarmCatalogProjectRow | null {
  const r = record(raw);
  const projectId = text(r.projectId).trim();
  const name = text(r.name).trim();
  if (!projectId) return null;
  const locations = Array.isArray(r.locations)
    ? r.locations
        .map(loc => parseLocationRow(loc, verifiedDeviceNames))
        .filter((loc): loc is SwarmCatalogLocationRow => loc !== null)
    : [];
  const locationIds = Array.isArray(r.locationIds)
    ? r.locationIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : locations.map(loc => loc.locationId);
  return {
    projectId,
    spaceId: text(r.spaceId),
    name: name || (locations[0]?.workspaceRef ? nameOf(locations[0].workspaceRef) : projectId),
    ...(text(r.iconRef).trim() ? { iconRef: text(r.iconRef).trim() } : {}),
    ...(text(r.color).trim() ? { color: text(r.color).trim() } : {}),
    locationIds,
    locations,
    createdAt: finiteNumber(r.createdAt),
    updatedAt: finiteNumber(r.updatedAt),
    archivedAt: finiteNumber(r.archivedAt),
    revision: finiteNumber(r.revision),
    anchor: text(r.anchor) || projectId,
  };
}

function parseSessionRow(raw: unknown, verifiedDeviceNames?: ReadonlyMap<string, string>): SwarmCatalogSessionRow | null {
  const r = record(raw);
  const sid = text(r.sid).trim();
  const projectId = text(r.projectId).trim();
  const writerRec = record(r.writer);
  const deviceId = text(writerRec.deviceId).trim();
  const gatewayId = text(writerRec.gatewayId).trim();
  const runtimeId = text(writerRec.runtimeId).trim() || 'default';
  const epoch = Math.max(1, Math.floor(finiteNumber(writerRec.epoch, 1)));
  if (!sid || !deviceId || !gatewayId) return null;
  const explicitSource = text(r.sourceDeviceName).trim();
  // Guard against raw deviceId masquerading as sourceDeviceName when unverified.
  const sanitizedExplicit =
    explicitSource && explicitSource !== deviceId ? explicitSource : undefined;
  const sourceDeviceName = resolveVerifiedSourceDeviceName({
    sourceDeviceName: sanitizedExplicit,
    sourceDeviceId: deviceId,
    verifiedDeviceNames,
  });
  const pinnedAt = optionalFinitePositive(r.pinnedAt);
  const taskArchivedAt = optionalFinitePositive(r.taskArchivedAt);
  const projectArchivedAt = optionalFinitePositive(r.projectArchivedAt);
  return {
    sid,
    spaceId: text(r.spaceId),
    projectId: projectId || `swarm:${deviceId}`,
    locationId: text(r.locationId),
    ...(text(r.parentSid).trim() ? { parentSid: text(r.parentSid).trim() } : {}),
    ...(text(r.forkSourceSid).trim() ? { forkSourceSid: text(r.forkSourceSid).trim() } : {}),
    title: text(r.title),
    ...(sourceDeviceName ? { sourceDeviceName } : {}),
    writer: { deviceId, gatewayId, runtimeId, epoch },
    contentRevision: finiteNumber(r.contentRevision),
    ...(text(r.lastSettledTurn).trim() ? { lastSettledTurn: text(r.lastSettledTurn).trim() } : {}),
    activityUpdatedAt: finiteNumber(r.activityUpdatedAt) || finiteNumber(r.updatedAt) || finiteNumber(r.createdAt),
    createdAt: finiteNumber(r.createdAt),
    updatedAt: finiteNumber(r.updatedAt) || finiteNumber(r.activityUpdatedAt),
    archivedAt: finiteNumber(r.archivedAt),
    ...(pinnedAt !== undefined ? { pinnedAt } : {}),
    ...(taskArchivedAt !== undefined ? { taskArchivedAt } : {}),
    ...(projectArchivedAt !== undefined ? { projectArchivedAt } : {}),
    readWatermark: finiteNumber(r.readWatermark),
    manualUnread: r.manualUnread === true,
    hasReplica: r.hasReplica === true,
    replicaRefs: Array.isArray(r.replicaRefs)
      ? r.replicaRefs.filter((v): v is string => typeof v === 'string' && v.length > 0)
      : [],
    partitionScope: text(r.partitionScope),
    ...(r.readOnly === true ? { readOnly: true } : {}),
    anchor: text(r.anchor) || sid,
  };
}


async function fetchAllCatalogPages(
  request: GatewayRequestFn,
  collection: SwarmCatalogCollection,
  maxPages = Infinity,
  limit = 100,
  minimumCoverage?: SwarmScopeVectors,
): Promise<{
  items: Row[];
  revision: number;
  complete: boolean;
  missingScopes: string[];
  coverage: SwarmScopeVectors;
}> {
  const items: Row[] = [];
  const seenAnchors = new Set<string>();
  let afterAnchor: string | undefined;
  let revision = 0;
  let complete = true;
  let hasMore = true;
  let cursorFailed = false;
  const missingSet = new Set<string>();
  let coverage: SwarmScopeVectors = {};
  const pageLimit = Math.max(1, Math.floor(maxPages));

  for (let page = 0; page < pageLimit; page++) {
    const body = afterAnchor ? { collection, limit, afterAnchor } : { collection, limit };
    const raw = record(await request('/api/yuri/swarm/catalog/page', 'POST', minimumCoverage ? { ...body, minimumCoverage } : body));
    const rev = finiteNumber(raw.revision);
    if (rev > revision) revision = rev;
    if (raw.complete !== true) complete = false;
    if (Array.isArray(raw.missingScopes)) {
      for (const s of raw.missingScopes) {
        if (typeof s === 'string' && s) missingSet.add(s);
      }
    }
    const rawCov = record(raw.coverage);
    const pageCov: Record<string, Record<string, number>> = {};
    for (const [scope, vec] of Object.entries(rawCov)) {
      const parsedVec: Record<string, number> = {};
      for (const [k, v] of Object.entries(record(vec))) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
          parsedVec[k] = v;
        }
      }
      pageCov[scope] = parsedVec;
    }
    // Validate each page before merging. A faster collection must not conceal a stale one.
    if (minimumCoverage) {
      const check = checkScopeCoverage(pageCov, minimumCoverage);
      if (!check.covers) {
        complete = false;
        for (const gap of check.gaps) missingSet.add(gap.scope);
        for (const scope of check.missingScopes) missingSet.add(scope);
        break;
      }
    }
    coverage = mergeScopeVectors(coverage, pageCov);
    const data = record(raw.data);
    if (!Array.isArray(data.items)) {
      complete = false;
      missingSet.add(`${collection}:invalid_page`);
      break;
    }
    if (data.preserved === true) {
      complete = false;
      missingSet.add(`${collection}:preserved`);
    }
    const pageItems = data.items.map(record);
    items.push(...pageItems);
    const nextAnchor = text(data.nextAnchor).trim();
    if (!nextAnchor) {
      hasMore = false;
      break;
    }
    if (seenAnchors.has(nextAnchor) || nextAnchor === afterAnchor) {
      complete = false;
      cursorFailed = true;
      missingSet.add(`${collection}:cursor_loop`);
      break;
    }
    if (pageItems.length === 0) {
      complete = false;
      cursorFailed = true;
      missingSet.add(`${collection}:cursor_stalled`);
      break;
    }
    seenAnchors.add(nextAnchor);
    afterAnchor = nextAnchor;
  }

  if (hasMore && !cursorFailed) {
    complete = false;
    missingSet.add(`${collection}:truncated`);
  }

  return {
    items,
    revision,
    complete,
    missingScopes: [...missingSet],
    coverage,
  };
}

export async function fetchSwarmCatalogSnapshot(
  request: GatewayRequestFn,
  status: SwarmStatus,
  verifiedDeviceNames?: ReadonlyMap<string, string>,
  options: { maxPages?: number; limit?: number; minimumCoverage?: SwarmScopeVectors } = {},
): Promise<SwarmCatalogSnapshot> {
  if (!status.available || !status.connected) {
    return EMPTY_SWARM_CATALOG_SNAPSHOT;
  }
  const maxPages = options.maxPages ?? Infinity;
  const limit = options.limit ?? 100;
  try {
    const [projectsPage, sessionsPage, tasksPage] = await Promise.all([
      fetchAllCatalogPages(request, 'projects', maxPages, limit, options.minimumCoverage),
      fetchAllCatalogPages(request, 'sessions', maxPages, limit, options.minimumCoverage),
      fetchAllCatalogPages(request, 'tasks', maxPages, limit, options.minimumCoverage).catch(() => ({
        items: [] as Row[],
        revision: 0,
        complete: false,
        missingScopes: ['tasks'],
        coverage: {} as SwarmScopeVectors,
      })),
    ]);

    const seenProjects = new Map<string, SwarmCatalogProjectRow>();
    for (const item of projectsPage.items) {
      const parsed = parseProjectRow(item, verifiedDeviceNames);
      if (parsed && !seenProjects.has(parsed.projectId)) {
        seenProjects.set(parsed.projectId, parsed);
      }
    }

    const seenSessions = new Map<string, SwarmCatalogSessionRow>();
    for (const item of sessionsPage.items) {
      const parsed = parseSessionRow(item, verifiedDeviceNames);
      if (parsed && !seenSessions.has(parsed.sid)) {
        seenSessions.set(parsed.sid, parsed);
      }
    }

    const seenTasks = new Map<string, SwarmCatalogSessionRow>();
    for (const item of tasksPage.items) {
      const parsed = parseSessionRow(item, verifiedDeviceNames);
      if (parsed && !seenTasks.has(parsed.sid)) {
        seenTasks.set(parsed.sid, parsed);
      }
    }

    const missingScopes = [
      ...new Set([
        ...projectsPage.missingScopes,
        ...sessionsPage.missingScopes,
        ...tasksPage.missingScopes,
      ]),
    ];

    const mergedCoverage = mergeScopeVectors(
      mergeScopeVectors(projectsPage.coverage, sessionsPage.coverage),
      tasksPage.coverage,
    );

    return {
      active: true,
      revision: Math.max(projectsPage.revision, sessionsPage.revision, tasksPage.revision),
      complete: projectsPage.complete && sessionsPage.complete && tasksPage.complete,
      missingScopes,
      coverage: mergedCoverage,
      projects: [...seenProjects.values()],
      sessions: [...seenSessions.values()],
      tasks: [...seenTasks.values()],
    };
  } catch (error) {
    return {
      ...EMPTY_SWARM_CATALOG_SNAPSHOT,
      active: false,
      complete: false,
      error: error instanceof Error ? error.message : String(error ?? 'catalog_read_failed'),
    };
  }
}

function isLocalSwarmWriter(session: SwarmCatalogSessionRow, status: SwarmStatus): boolean {
  const self = status.self;
  if (!self) return false;
  return session.writer.deviceId === self.deviceId && session.writer.gatewayId === self.instanceId;
}

/** Resolve one authorized catalog link independently of sidebar search, paging and archive filters. */
export function linkedSessionTarget(raw: unknown, sid: string, status: SwarmStatus): Extract<ChatTarget, { kind: 'session' }> | undefined {
  const data = record(record(raw).data);
  const session = parseSessionRow(data.session);
  if (!status.connected || !status.self || !session || session.sid !== sid) return;
  if (isLocalSwarmWriter(session, status)) {
    const local = record(data.local), id = text(local.id), directory = text(local.directory);
    return id && directory ? { kind: 'session', id, directory, title: session.title } : undefined;
  }
  const project = parseProjectRow(data.project);
  if (project && project.projectId !== session.projectId) return;
  const { writer, locationId, projectId } = session;
  const directory = project?.locations.find(loc => loc.locationId === locationId)?.workspaceRef ?? `swarm://${projectId}`;
  const remote: RemoteRuntimeTarget = {
    hubId: SWARM_REMOTE_HUB_ID, hostId: writer.deviceId, instanceId: writer.gatewayId,
    scopeGeneration: encodeSwarmScopeGeneration(writer.runtimeId, writer.epoch, locationId, swarmAccountScopeKey(status.self)),
  };
  const draft = remoteProjectDraft({
    id: `swarm:${writer.deviceId}:${projectId}`, hostId: writer.deviceId, remoteProjectId: projectId,
    path: directory, paths: [directory], label: project?.name ?? nameOf(directory),
    remoteState: session.hasReplica || status.devices.some(d => d.deviceId === writer.deviceId && d.online) ? 'ok' : 'host-unavailable',
  }, remote, session.sourceDeviceName || status.devices.find(d => d.deviceId === writer.deviceId)?.name || '');
  return { kind: 'session', id: sid, directory, title: session.title, remote, remoteProject: { ...draft, hubProjectId: projectId } };
}

export function projectSwarmCatalogForDesktop(input: {
  status: SwarmStatus;
  verifiedDeviceNames: ReadonlyMap<string, string>;
  projects: readonly SwarmCatalogProjectRow[];
  sessions: readonly SwarmCatalogSessionRow[];
  tasks: readonly SwarmCatalogSessionRow[];
  localProjects: readonly Project[];
  localSessions: readonly Session[];
  searchQuery?: string;
  /** When true (authorized_offline), keeps previously authorized projects/sessions visible but marks them strictly offline/read-only. */
  offline?: boolean;
}): SwarmDesktopProjection {
  const { status, verifiedDeviceNames, projects, sessions, tasks, localSessions } = input;
  if (!status.available || !status.connected) {
    return EMPTY_SWARM_DESKTOP_PROJECTION;
  }

  const q = (input.searchQuery ?? '').trim().toLowerCase();
  const self = status.self;
  const localDeviceId = self?.deviceId;
  const localDeviceName = localDeviceId ? verifiedDeviceNames.get(localDeviceId) : undefined;
  const deviceOnlineById = new Map<string, boolean>(status.devices.map(d => [d.deviceId, d.online]));

  const localSessionIds = new Set(localSessions.map(s => s.id));
  const sourceDeviceNameByLocalSessionId = new Map<string, string>();
  const projectById = new Map(projects.map(p => [p.projectId, p]));

  // Merge sessions and tasks by sid (preferring the richer record when both exist).
  const allCatalogSessions = new Map<string, SwarmCatalogSessionRow>();
  for (const row of sessions) allCatalogSessions.set(row.sid, row);
  for (const row of tasks) {
    if (!allCatalogSessions.has(row.sid)) allCatalogSessions.set(row.sid, row);
  }

  // Group non-local-owned (cross-device) sessions by (projectId, writer.deviceId, writer.gatewayId).
  type RemoteGroupBucket = {
    key: string;
    project: SwarmCatalogProjectRow | undefined;
    projectId: string;
    locationId?: string;
    deviceId: string;
    gatewayId: string;
    runtimeId: string;
    hostName: string;
    online: boolean;
    workspaceRef: string;
    sessions: SwarmCatalogSessionRow[];
  };
  const remoteBuckets = new Map<string, RemoteGroupBucket>();

  // Ensure cross-device Swarm projects with 0 sessions yet are still discoverable for cross-device New Session.
  for (const project of projects) {
    if (project.archivedAt > 0) continue;
    for (const loc of project.locations) {
      if (self && loc.instance.deviceId === self.deviceId && loc.instance.gatewayId === self.instanceId) {
        continue;
      }
      const bucketKey = `${project.projectId}\0${loc.instance.deviceId}\0${loc.instance.gatewayId}`;
      if (remoteBuckets.has(bucketKey)) continue;
      const hostName =
        loc.sourceDeviceName ??
        verifiedDeviceNames.get(loc.instance.deviceId) ??
        '';
      remoteBuckets.set(bucketKey, {
        key: bucketKey,
        project,
        projectId: project.projectId,
        locationId: loc.locationId,
        deviceId: loc.instance.deviceId,
        gatewayId: loc.instance.gatewayId,
        runtimeId: loc.instance.runtimeId,
        hostName,
        online: deviceOnlineById.get(loc.instance.deviceId) === true,
        workspaceRef: loc.workspaceRef || `swarm://${project.projectId}`,
        sessions: [],
      });
    }
  }

  for (const row of allCatalogSessions.values()) {
    if (row.archivedAt > 0 || row.parentSid) continue;
    const isSelfWriter = isLocalSwarmWriter(row, status);
    const resolvedName =
      resolveVerifiedSourceDeviceName({
        sourceDeviceName: row.sourceDeviceName,
        sourceDeviceId: row.writer.deviceId,
        verifiedDeviceNames,
      }) ?? (isSelfWriter ? localDeviceName : undefined);

    if (isSelfWriter && localSessionIds.has(row.sid)) {
      if (resolvedName) sourceDeviceNameByLocalSessionId.set(row.sid, resolvedName);
      continue;
    }
    // Keep pure local sessions owned by app.sessions() even when sid differs from nativeSessionId;
    // only project remote devices (different deviceId/gatewayId) into cross-device sidebar rows.
    if (isSelfWriter) {
      if (resolvedName) sourceDeviceNameByLocalSessionId.set(row.sid, resolvedName);
      continue;
    }

    const project = projectById.get(row.projectId);
    const matchedLocation =
      project?.locations.find(loc => loc.locationId === row.locationId) ??
      project?.locations.find(
        loc => loc.instance.deviceId === row.writer.deviceId && loc.instance.gatewayId === row.writer.gatewayId,
      );
    const hostName =
      resolvedName ??
      matchedLocation?.sourceDeviceName ??
      verifiedDeviceNames.get(row.writer.deviceId) ??
      '';
    const deviceOnline = deviceOnlineById.get(row.writer.deviceId) === true;
    const bucketKey = `${row.projectId}\0${row.writer.deviceId}\0${row.writer.gatewayId}`;
    let bucket = remoteBuckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        key: bucketKey,
        project,
        projectId: row.projectId,
        locationId: matchedLocation?.locationId || row.locationId || undefined,
        deviceId: row.writer.deviceId,
        gatewayId: row.writer.gatewayId,
        runtimeId: row.writer.runtimeId,
        hostName,
        online: deviceOnline,
        workspaceRef: matchedLocation?.workspaceRef || `swarm://${row.projectId}`,
        sessions: [],
      };
      remoteBuckets.set(bucketKey, bucket);
    }
    bucket.sessions.push(row);
  }

  // Also tag existing local sessions with verified local device name when multiple devices exist.
  if (localDeviceName) {
    for (const s of localSessions) {
      if (!sourceDeviceNameByLocalSessionId.has(s.id)) {
        sourceDeviceNameByLocalSessionId.set(s.id, localDeviceName);
      }
    }
  }

  const remoteProjects: RemoteProjectSourceInput[] = [];
  const remoteProjectById = new Map<string, RemoteProjectSourceInput>();
  const locationByRemoteProjectId = new Map<string, SwarmProjectLocationMeta>();
  const remoteTasks: RemoteTaskSourceInput[] = [];
  const unreadEntityKeys = new Set<string>();
  const pinnedEntityKeys = new Set<string>();

  for (const bucket of remoteBuckets.values()) {
    const sortedRows = [...bucket.sessions].sort((a, b) => b.activityUpdatedAt - a.activityUpdatedAt);
    const projectLabel = bucket.project?.name?.trim() || nameOf(bucket.workspaceRef) || bucket.projectId;
    const filteredRows = q
      ? sortedRows.filter(
          row =>
            row.title.toLowerCase().includes(q) ||
            projectLabel.toLowerCase().includes(q) ||
            bucket.hostName.toLowerCase().includes(q),
        )
      : sortedRows;
    if (q && filteredRows.length === 0 && !projectLabel.toLowerCase().includes(q)) {
      continue;
    }

    const remoteProjectId = `swarm:${bucket.deviceId}:${bucket.projectId}`;
    const hasAnyReplica = sortedRows.some(r => r.hasReplica);
    const effectiveOnline = input.offline === true ? false : bucket.online;
    const canInteract = input.offline === true ? false : effectiveOnline || hasAnyReplica;
    const accountScope = swarmAccountScopeKey(input.status.self);
    const hostRecord: RemoteHost = {
      id: bucket.deviceId,
      name: bucket.hostName || bucket.deviceId,
      state: effectiveOnline ? 'connected' : canInteract ? 'connected' : 'offline',
      available: canInteract,
      source: 'relay',
      instanceId: bucket.gatewayId,
      scopeGeneration: encodeSwarmScopeGeneration(bucket.runtimeId, undefined, undefined, accountScope),
    };
    const remoteProject: RemoteProject = {
      id: remoteProjectId,
      hostId: bucket.deviceId,
      remoteProjectId: bucket.projectId,
      path: bucket.workspaceRef,
      paths: [bucket.workspaceRef],
      label: projectLabel,
      ...(bucket.project?.iconRef ? { icon: bucket.project.iconRef } : {}),
      ...(bucket.project?.color ? { color: bucket.project.color } : {}),
      remoteState: canInteract ? 'ok' : 'host-unavailable',
    };
    const runtimeTarget: RemoteRuntimeTarget = {
      hubId: SWARM_REMOTE_HUB_ID,
      hostId: bucket.deviceId,
      instanceId: bucket.gatewayId,
      scopeGeneration: encodeSwarmScopeGeneration(bucket.runtimeId, undefined, bucket.locationId, accountScope),
    };
    const entry: RemoteProjectEntry = {
      key: `${SWARM_REMOTE_HUB_ID}:${bucket.deviceId}:${bucket.projectId}`,
      project: remoteProject,
      host: hostRecord,
      target: runtimeTarget,
      online: canInteract,
    };

    const orderedRows: RemoteSidebarSessionRow[] = [];
    for (const row of filteredRows) {
      const isPinned = typeof row.pinnedAt === 'number' && row.pinnedAt > 0;
      const isUnread = row.manualUnread || (row.readWatermark > 0 && row.activityUpdatedAt > row.readWatermark);
      const isProjectArchived = typeof row.projectArchivedAt === 'number' && row.projectArchivedAt > 0;
      const isTaskArchived = typeof row.taskArchivedAt === 'number' && row.taskArchivedAt > 0;
      const entityKey = remoteSessionEntityKey(
        locationSessionKey(
          { hubId: SWARM_REMOTE_HUB_ID, hostId: bucket.deviceId, directory: bucket.workspaceRef },
          row.sid,
        ),
      );
      if (isPinned && !isProjectArchived) pinnedEntityKeys.add(entityKey);
      if (isUnread && (!isProjectArchived || !isTaskArchived)) unreadEntityKeys.add(entityKey);

      const sidebarRow: RemoteSidebarSessionRow = {
        id: row.sid,
        title: row.title,
        directory: bucket.workspaceRef,
        updated: row.updatedAt,
        activity: row.activityUpdatedAt,
        created: row.createdAt,
        workspaceId: null,
        archived: row.archivedAt > 0 || isProjectArchived,
        archivedAt: Math.max(row.archivedAt, row.projectArchivedAt ?? 0),
        ...(row.sourceDeviceName ? { sourceDeviceName: row.sourceDeviceName } : {}),
        swarmWriterEpoch: row.writer.epoch,
      };

      if (!isTaskArchived) {
        remoteTasks.push({
          identity: remoteSessionLocationIdentity(entry, bucket.workspaceRef, row.sid),
          hostName: bucket.hostName,
          entry,
          projectLabel,
          session: sidebarRow,
          pinned: isPinned,
        });
      }
      if (!isProjectArchived) {
        orderedRows.push(sidebarRow);
      }
    }

    const latestActivity = orderedRows[0]?.activity ?? bucket.project?.updatedAt ?? 0;
    const sourceInput: RemoteProjectSourceInput = {
      latestActivity,
      entry,
      label: projectLabel,
      hostName: bucket.hostName,
      isSshHost: false,
      online: canInteract,
      loading: false,
      hasMore: false,
      complete: true,
      status: resolveSwarmHostStatus(effectiveOnline, canInteract),
      orderedRows,
      runningSessionIds: new Set<string>(),
    };
    remoteProjects.push(sourceInput);
    remoteProjectById.set(remoteProjectId, sourceInput);
    locationByRemoteProjectId.set(remoteProjectId, {
      projectId: bucket.projectId,
      ...(bucket.locationId ? { locationId: bucket.locationId } : {}),
      deviceId: bucket.deviceId,
      gatewayId: bucket.gatewayId,
      runtimeId: bucket.runtimeId,
      workspaceRef: bucket.workspaceRef,
      ...(bucket.hostName ? { sourceDeviceName: bucket.hostName } : {}),
    });
  }

  remoteTasks.sort((a, b) => b.session.activity - a.session.activity);

  const hasMultipleDevices = hasMultipleSourceDevices(
    [
      ...localSessions.map(s => ({
        sourceDeviceName: sourceDeviceNameByLocalSessionId.get(s.id) ?? localDeviceName,
        isRemote: false,
      })),
      ...remoteTasks.map(item => ({
        sourceDeviceName: item.session.sourceDeviceName ?? (item.hostName || undefined),
        isRemote: true,
      })),
    ],
    localDeviceName,
  );

  const sourceDeviceContext: SessionSourceDisplayContext = {
    ...(localDeviceId ? { localDeviceId } : {}),
    ...(localDeviceName ? { localDeviceName } : {}),
    hasMultipleDevices,
  };

  return {
    sourceDeviceContext,
    sourceDeviceNameByLocalSessionId,
    remoteProjects,
    remoteProjectById,
    locationByRemoteProjectId,
    remoteTasks,
    statusProjection: {
      runningEntityKeys: new Set<string>(),
      unreadEntityKeys,
      pinnedEntityKeys,
      runStartEntries: [],
    },
  };
}

export function parseLiveState(raw: unknown): SwarmSessionLiveState | undefined {
  const r = record(raw);
  const st = text(r.status);
  if (
    st !== 'idle' &&
    st !== 'running' &&
    st !== 'waiting_input' &&
    st !== 'waiting_approval' &&
    st !== 'queued' &&
    st !== 'error' &&
    st !== 'unknown'
  ) {
    return undefined;
  }
  return {
    status: st,
    ...(typeof r.title === 'string' ? { title: r.title } : {}),
    ...(Array.isArray(r.inbox) && r.inbox.every(item => text(record(item).id)) ? { inbox: r.inbox.map(record) } : {}),
    ...(typeof r.nextPrompt === 'string' ? { nextPrompt: r.nextPrompt } : {}),
    ...(Array.isArray(r.children) ? { children: r.children.map(record) } : {}),
    ...(Array.isArray(r.shells) ? { shells: r.shells.map(record) } : {}),
    ...(r.selection && typeof r.selection === 'object' ? { selection: record(r.selection) } : {}),
    ...(Array.isArray(r.pendingPermissions) ? { pendingPermissions: r.pendingPermissions.map(record) } : {}),
    ...(Array.isArray(r.pendingQuestions) ? { pendingQuestions: r.pendingQuestions.map(record) } : {}),
    ...(typeof r.queueDepth === 'number' && Number.isFinite(r.queueDepth) ? { queueDepth: r.queueDepth } : {}),
    ...(typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? { updatedAt: r.updatedAt } : {}),
  };
}

export function parseSwarmTranscriptMessages(rawPage: unknown): Message[] {
  if (!Array.isArray(rawPage) || rawPage.length === 0) return [];
  const parsed: Message[] = [];
  for (let i = 0; i < rawPage.length; i++) {
    const item = record(rawPage[i]);
    const direct = messageFrom(item);
    if (direct) {
      parsed.push(direct);
      continue;
    }
    // Support Gateway TurnPages `{ info, parts }` shape and minimal replica chunks.
    const info = record(item.info);
    if (text(info.id) && text(info.role)) {
      const fromInfo = messageFrom({ ...info, parts: Array.isArray(item.parts) ? item.parts : [] });
      if (fromInfo) {
        parsed.push(fromInfo);
        continue;
      }
    }
    const contentText = text(item.text) || text(item.content);
    if (contentText) {
      parsed.push({
        id: text(item.id) || `swarm-chunk-${i}`,
        role: text(item.role) || 'assistant',
        text: contentText,
        reasoning: '',
        tools: [],
        cards: [],
        files: [],
        error: '',
      });
    }
  }
  return parsed;
}

export async function openSwarmSessionPage(
  request: GatewayRequestFn,
  input: {
    commandsOnly?: boolean;
    sid: string;
    before?: string;
    limit?: number;
    knownContentRevision?: number;
    knownWriterEpoch?: number;
    knownPageDigest?: string;
    localOnly?: boolean;
    prefetch?: boolean;
    allowReplica?: boolean;
  },
): Promise<SwarmSessionOpenResult> {
  const payload: Record<string, unknown> = {
    sid: input.sid,
    ...(input.commandsOnly && { commandsOnly: true }),
    ...(input.before ? { before: input.before } : {}),
    ...(typeof input.limit === 'number' ? { limit: input.limit } : {}),
    ...(typeof input.knownContentRevision === 'number' ? { knownContentRevision: input.knownContentRevision } : {}),
    ...(typeof input.knownWriterEpoch === 'number' ? { knownWriterEpoch: input.knownWriterEpoch } : {}),
    ...(typeof input.knownPageDigest === 'string' && input.knownPageDigest ? { knownPageDigest: input.knownPageDigest } : {}),
    ...(input.localOnly === true ? { localOnly: true } : {}),
    ...(input.prefetch === true ? { prefetch: true } : {}),
    ...(typeof input.allowReplica === 'boolean' ? { allowReplica: input.allowReplica } : {}),
  };
  const envelope = record(await request('/api/yuri/swarm/catalog/session/open', 'POST', payload));
  const data = record(envelope.data);
  const sid = text(data.sid).trim() || input.sid;
  if (sid !== input.sid || envelope.error) {
    const code = text(record(envelope.error).code) || 'session_source_unavailable';
    throw Object.assign(new Error(code), { code });
  }
  const writerEpoch = Math.max(1, Math.floor(finiteNumber(data.writerEpoch, 1)));
  const coverage = record(data.bodyCoverage);
  const readOnly = data.readOnly === true || data.executionAvailable === false;
  const messages = parseSwarmTranscriptMessages(data.page);
  const nextRaw = text(data.next).trim();
  const sourceDeviceName = normalizeSourceDeviceName(text(data.sourceDeviceName) || undefined);
  const pageDigest = !readOnly && !input.before && typeof data.pageDigest === 'string' ? data.pageDigest.trim() : '';
  return {
    sid,
    messages,
    ...(pageDigest ? { pageDigest } : {}),
    unchanged: data.unchanged === true,
    next: nextRaw || null,
    writerEpoch,
    contentRevision: finiteNumber(data.contentRevision),
    eventCut: !readOnly && typeof data.eventCut === 'number' && Number.isFinite(data.eventCut) ? data.eventCut : null,
    liveState: readOnly ? undefined : parseLiveState(data.liveState),
    ...(!readOnly && Array.isArray(data.commands) && { commands: data.commands.map(record) }),
    readOnly,
    executionAvailable: !readOnly,
    ...(coverage.writerEpoch === writerEpoch && { bodyCoverage: {
      writerEpoch, complete: coverage.complete === true, waiting: coverage.waiting === true,
      ...(typeof coverage.coveredThroughTurn === 'string' && { coveredThroughTurn: coverage.coveredThroughTurn }),
      ...(typeof coverage.targetTurn === 'string' && { targetTurn: coverage.targetTurn }),
      ...(typeof coverage.missingBefore === 'string' || coverage.missingBefore === null ? { missingBefore: coverage.missingBefore } : {}),
    } }),
    ...(sourceDeviceName ? { sourceDeviceName } : {}),
    ...(envelope.servingInstance ? { servingInstance: envelope.servingInstance as SwarmServingInstance } : {}),
  };
}

export async function reconcileSwarmSessionReceipt(
  request: GatewayRequestFn,
  input:
    | { sid: string; commandId: string }
    | { projectId: string; locationId?: string; createId: string },
  expectedWriterEpoch?: number,
): Promise<{ status: SwarmSessionReceiptStatus; receipt?: Row }> {
  const envelope = record(await request('/api/yuri/swarm/catalog/session/receipt', 'POST', input));
  const data = record(envelope.data);
  const receipt = record(data.receipt);
  const commandId = 'sid' in input ? input.commandId : input.createId;
  const resource = 'sid' in input ? input.sid : input.projectId;
  const target = record(receipt.target);
  const serving = record(envelope.servingInstance);
  if ((receipt.commandId !== undefined && receipt.commandId !== commandId) ||
      (receipt.resourceId !== undefined && receipt.resourceId !== resource) ||
      (expectedWriterEpoch !== undefined && receipt.writerEpoch !== undefined && receipt.writerEpoch !== expectedWriterEpoch) ||
      (target.deviceId && serving.deviceId && target.deviceId !== serving.deviceId) ||
      (target.gatewayId && serving.gatewayId && target.gatewayId !== serving.gatewayId) ||
      (receipt.scopeKind !== undefined && receipt.scopeKind !== ('sid' in input ? 'session' : 'project')) ||
      (!data.receipt && (data.status === 'accepted' || data.status === 'completed'))) {
    return { status: 'unknown' };
  }
  const rawStatus = text(data.status);
  const status: SwarmSessionReceiptStatus =
    rawStatus === 'accepted' ||
    rawStatus === 'completed' ||
    rawStatus === 'rejected' ||
    rawStatus === 'pending' ||
    rawStatus === 'unknown'
      ? rawStatus
      : 'unknown';
  return {
    status,
    ...(data.receipt && typeof data.receipt === 'object' ? { receipt: record(data.receipt) } : {}),
  };
}

export type SwarmCreateSessionResult = Readonly<{
  sid: string;
  title: string;
  writerEpoch: number;
  directory: string;
  sourceDeviceName?: string;
  servingInstance?: SwarmServingInstance;
  reconciled?: boolean;
}>;

function extractCreatedSessionFromResult(
  rawData: Row,
  receipt: Row | undefined,
  fallbackDirectory: string,
  fallbackTitle: string,
  servingInstance?: SwarmServingInstance,
): SwarmCreateSessionResult | null {
  const sessionObj = record(rawData.session);
  const receiptResult = record(receipt?.result);
  const receiptData = record(receiptResult.data);
  const sid =
    text(rawData.sid).trim() ||
    text(sessionObj.sid).trim() ||
    text(receiptResult.sid).trim() ||
    text(receiptResult.id).trim() ||
    text(receiptData.sid).trim() ||
    text(receiptData.id).trim();
  if (!sid) return null;
  const title =
    text(rawData.title).trim() ||
    text(sessionObj.title).trim() ||
    text(receiptResult.title).trim() ||
    text(receiptData.title).trim() ||
    fallbackTitle;
  const directory =
    text(rawData.directory).trim() ||
    text(receiptResult.directory).trim() ||
    text(receiptData.directory).trim() ||
    fallbackDirectory;
  const writerRec = record(sessionObj.writer);
  const writerEpoch = Math.max(
    1,
    Math.floor(
      finiteNumber(
        rawData.writerEpoch ?? writerRec.epoch ?? receipt?.writerEpoch ?? receiptResult.writerEpoch,
        1,
      ),
    ),
  );
  const sourceDeviceName = normalizeSourceDeviceName(
    text(rawData.sourceDeviceName) ||
      text(sessionObj.sourceDeviceName) ||
      text(receiptResult.sourceDeviceName) ||
      undefined,
  );
  return {
    sid,
    title,
    writerEpoch,
    directory,
    ...(sourceDeviceName ? { sourceDeviceName } : {}),
    ...(servingInstance ? { servingInstance } : {}),
  };
}

export async function createSwarmSession(
  request: GatewayRequestFn,
  input: {
    projectId: string;
    commandId: string;
    locationId?: string;
    directory?: string;
    title?: string;
    agent?: string;
    model?: { providerID: string; id: string; variant?: string };
  },
): Promise<SwarmCreateSessionResult> {
  const body: Record<string, unknown> = {
    ...(input.directory ? { directory: input.directory } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(input.agent ? { agent: input.agent } : {}),
    ...(input.model ? { model: input.model } : {}),
  };
  const payload = {
    projectId: input.projectId,
    ...(input.locationId ? { locationId: input.locationId } : {}),
    commandId: input.commandId,
    kind: 'create' as const,
    body,
  };
  const receiptInput = {
    projectId: input.projectId,
    ...(input.locationId ? { locationId: input.locationId } : {}),
    createId: input.commandId,
  };
  const fallbackDir = input.directory ?? '';
  const fallbackTitle = input.title ?? '';

  try {
    const envelope = record(await request('/api/yuri/swarm/catalog/session/command', 'POST', payload));
    const data = record(envelope.data);
    const status = text(data.status);
    const receipt = data.receipt && typeof data.receipt === 'object' ? record(data.receipt) : undefined;
    const servingInstance = envelope.servingInstance as SwarmServingInstance | undefined;
    if (status === 'admitted' || status === 'duplicate') {
      const parsed = extractCreatedSessionFromResult(data, receipt, fallbackDir, fallbackTitle, servingInstance);
      if (parsed) return parsed;
    }
    if (status === 'pending') {
      const checked = await reconcileSwarmSessionReceipt(request, receiptInput);
      if (checked.status === 'accepted' || checked.status === 'completed') {
        const parsed = extractCreatedSessionFromResult(
          {},
          checked.receipt ?? receipt,
          fallbackDir,
          fallbackTitle,
          servingInstance,
        );
        if (parsed) return { ...parsed, reconciled: true };
      }
      throw new Error('Swarm session creation is still pending');
    }
    const err = record(envelope.error);
    throw Object.assign(new Error(text(err.message) || text(err.code) || 'Swarm session creation rejected'), {
      code: text(err.code) || 'create_rejected',
    });
  } catch (error) {
    const errRec = record(error);
    const httpStatus = typeof errRec.status === 'number' ? errRec.status : undefined;
    if (
      httpStatus !== undefined &&
      httpStatus >= 400 &&
      httpStatus < 500 &&
      httpStatus !== 408 &&
      httpStatus !== 429
    ) {
      throw error;
    }
    // Uncertain transport failure -> reconcile create receipt by (projectId, locationId, createId) instead of blind retry.
    const checked = await reconcileSwarmSessionReceipt(request, receiptInput);
    if (checked.status === 'accepted' || checked.status === 'completed') {
      const parsed = extractCreatedSessionFromResult({}, checked.receipt, fallbackDir, fallbackTitle);
      if (parsed) return { ...parsed, reconciled: true };
    }
    throw error;
  }
}

export type SwarmBinaryPutFn = (
  path: string,
  init: {
    headers: Record<string, string>;
    body: Uint8Array;
  },
) => Promise<{ status: number; body: unknown }>;

export type SwarmUploadedAttachment = Readonly<{
  attachmentId: string;
  uri: string;
  path: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
}>;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Pure JS RFC 6234 SHA-256 hex digest (works in QuickJS/Hermes/Node/browser without subtle crypto). */
export function sha256Hex(input: Uint8Array): string {
  const len = input.byteLength;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(input);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^
        ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^
        (w[i - 15]! >>> 3);
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^
        ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^
        (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map(v => v.toString(16).padStart(8, '0')).join('');
}

const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < alphabet.length; i++) {
    table[alphabet.charCodeAt(i)] = i;
  }
  return table;
})();

export function decodeBase64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '');
  if (!clean) return new Uint8Array(0);
  if (clean.length % 4 !== 0) {
    throw Object.assign(new Error('Invalid base64 payload'), { code: 'invalid_attachment_data' });
  }
  let pad = 0;
  if (clean.endsWith('==')) pad = 2;
  else if (clean.endsWith('=')) pad = 1;
  const outLen = (clean.length / 4) * 3 - pad;
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = clean.charCodeAt(i + 2);
    const c3 = clean.charCodeAt(i + 3);
    const v0 = c0 < 128 ? BASE64_LOOKUP[c0]! : -1;
    const v1 = c1 < 128 ? BASE64_LOOKUP[c1]! : -1;
    const v2 = c2 === 61 ? 0 : c2 < 128 ? BASE64_LOOKUP[c2]! : -1;
    const v3 = c3 === 61 ? 0 : c3 < 128 ? BASE64_LOOKUP[c3]! : -1;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) {
      throw Object.assign(new Error('Invalid base64 character'), { code: 'invalid_attachment_data' });
    }
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (outIdx < outLen) out[outIdx++] = (triple >>> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (triple >>> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = triple & 0xff;
  }
  return out;
}

export function fileUriFromRemotePath(hostPath: string): string {
  const trimmed = hostPath.trim();
  if (/^file:/i.test(trimmed)) {
    if (typeof URL === 'function') {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'file:') return parsed.href;
      } catch {
        // Keep original file URI when URL parser rejects non-standard host syntax.
      }
    }
    return trimmed;
  }
  const normalized = trimmed.replace(/\\/g, '/');
  const isDrive = /^[a-zA-Z]:\//.test(normalized);
  const rawSegments = normalized.split('/');
  const encodedSegments = rawSegments.map((seg, idx) =>
    idx === 0 && isDrive && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg),
  );
  const encoded = encodedSegments.join('/');
  const pathname = encoded.startsWith('/') ? encoded : `/${encoded}`;
  if (typeof URL === 'function') {
    try {
      const parsed = new URL(`file://localhost${pathname}`);
      parsed.hostname = '';
      return parsed.href;
    } catch {
      // Fall back to RFC 8089 file URI formatting.
    }
  }
  return `file://${pathname}`;
}

function parseDataUriPayload(dataUri: string): { mime: string; contentBase64: string } | null {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUri.trim());
  if (!match) return null;
  return { mime: match[1]!, contentBase64: match[2]! };
}

function sanitizeAttachmentId(raw?: string): string {
  const stripped = (raw ?? '').replace(/^local-attachment:/i, '').replace(/[^a-zA-Z0-9._-]/g, '_');
  if (/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(stripped)) return stripped;
  return `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function createFetchBinaryPut(
  baseUrl: string,
  extraHeaders?: Record<string, string>,
): SwarmBinaryPutFn {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return async (reqPath, init) => {
    const response = await fetch(`${cleanBase}${reqPath}`, {
      method: 'PUT',
      headers: {
        ...(extraHeaders ?? {}),
        ...init.headers,
      },
      body: init.body as unknown as BodyInit,
    });
    const body = await response.json().catch(() => ({}));
    return { status: response.status, body };
  };
}

export async function uploadSwarmSessionAttachment(
  binaryPut: SwarmBinaryPutFn,
  input: {
    attachmentId?: string;
    sid?: string;
    projectId?: string;
    locationId?: string;
    name: string;
    mime?: string;
    bytes?: Uint8Array;
    dataUri?: string;
    temporary?: boolean;
  },
): Promise<SwarmUploadedAttachment> {
  if (!input.sid && !input.projectId) {
    throw Object.assign(new Error('sid or projectId is required for Swarm attachment upload'), {
      code: 'validation_error',
    });
  }
  let bytes = input.bytes;
  let inferredMime = input.mime?.trim() || '';
  if (!bytes) {
    if (!input.dataUri) {
      throw Object.assign(new Error('Attachment bytes or dataUri is required'), {
        code: 'invalid_attachment_data',
      });
    }
    const parsedData = parseDataUriPayload(input.dataUri);
    if (!parsedData) {
      throw Object.assign(new Error('Invalid staged attachment data URI'), {
        code: 'invalid_attachment_data',
      });
    }
    if (!inferredMime) inferredMime = parsedData.mime;
    bytes = decodeBase64ToBytes(parsedData.contentBase64);
  }
  const mime = inferredMime || 'application/octet-stream';
  const expectedSha256 = sha256Hex(bytes);
  const attachmentId = sanitizeAttachmentId(input.attachmentId);
  const params = new URLSearchParams();
  if (input.sid) params.set('sid', input.sid);
  if (input.projectId) params.set('projectId', input.projectId);
  if (input.locationId) params.set('locationId', input.locationId);
  if (input.temporary !== false) params.set('storage', 'temporary');

  const reqPath = `/api/yuri/swarm/catalog/session/attachment/${encodeURIComponent(attachmentId)}?${params.toString()}`;
  const res = await binaryPut(reqPath, {
    headers: {
      'content-type': mime,
      'x-yuri-mime': mime,
      'x-yuri-filename': encodeURIComponent(input.name),
      'x-yuri-content-length': String(bytes.byteLength),
      'x-yuri-sha256': expectedSha256,
    },
    body: bytes,
  });

  const envelope = record(res.body);
  if (res.status < 200 || res.status >= 300) {
    const err = record(envelope.error);
    const code = text(err.code) || (res.status === 413 ? 'attachment_too_large' : 'attachment_upload_failed');
    throw Object.assign(new Error(text(err.message) || `Attachment upload failed (${res.status})`), {
      status: res.status,
      code,
    });
  }
  const data = record(envelope.data ?? envelope);
  const remotePath = text(data.path).trim();
  const respSha = text(data.sha256).trim();
  const respSize = typeof data.size === 'number' && Number.isFinite(data.size) ? data.size : -1;
  if (data.success !== true || !remotePath || respSha !== expectedSha256 || respSize !== bytes.byteLength) {
    throw Object.assign(new Error('Swarm attachment upload verification failed'), {
      code: 'attachment_upload_verify_failed',
    });
  }
  return {
    attachmentId: text(data.attachmentId).trim() || attachmentId,
    uri: fileUriFromRemotePath(remotePath),
    path: remotePath,
    name: input.name,
    mime: text(data.mime).trim() || mime,
    size: respSize,
    sha256: respSha,
  };
}

export async function sendSwarmSessionCommand(
  request: GatewayRequestFn,
  input: {
    sid: string;
    commandId: string;
    writerEpoch?: number;
    kind: SwarmSessionCommandKind;
    inputId?: string;
    pendingId?: string;
    expectedRevision?: number;
    body: Record<string, unknown>;
  },
): Promise<SwarmSessionCommandResult> {
  const payload: Record<string, unknown> = {
    sid: input.sid,
    commandId: input.commandId,
    kind: input.kind,
    body: input.body,
    ...(typeof input.writerEpoch === 'number' ? { writerEpoch: input.writerEpoch } : {}),
    ...(input.inputId ? { inputId: input.inputId } : {}),
    ...(input.pendingId ? { pendingId: input.pendingId } : {}),
    ...(typeof input.expectedRevision === 'number' ? { expectedRevision: input.expectedRevision } : {}),
  };

  try {
    const envelope = record(await request('/api/yuri/swarm/catalog/session/command', 'POST', payload));
    const data = record(envelope.data);
    const rawStatus = text(data.status);
    const receipt = data.receipt && typeof data.receipt === 'object' ? record(data.receipt) : undefined;
    const nativeInputId = text(data.nativeInputId) || undefined;
    if (receipt && ((receipt.commandId !== undefined && receipt.commandId !== input.commandId) ||
        (receipt.resourceId !== undefined && receipt.resourceId !== input.sid) ||
        (receipt.writerEpoch !== undefined && input.writerEpoch !== undefined && receipt.writerEpoch !== input.writerEpoch))) {
      return { status: 'unknown' };
    }
    if (rawStatus === 'admitted' || rawStatus === 'duplicate') {
      return { status: rawStatus, nativeInputId, receipt };
    }
    if (rawStatus === 'pending') {
      const checked = await reconcileSwarmSessionReceipt(request, {
        sid: input.sid,
        commandId: input.commandId,
      }, input.writerEpoch).catch(() => ({ status: 'pending' as const, receipt }));
      if (checked.status === 'accepted' || checked.status === 'completed') {
        return { status: 'admitted', nativeInputId, receipt: checked.receipt ?? receipt, reconciled: true };
      }
      if (checked.status === 'rejected') {
        return { status: 'rejected', receipt: checked.receipt ?? receipt, reconciled: true };
      }
      return { status: 'pending', nativeInputId, receipt: checked.receipt ?? receipt, reconciled: true };
    }
    const err = record(envelope.error);
    return {
      status: rawStatus === 'conflict' ? 'conflict' : 'rejected',
      receipt,
      errorCode: text(err.code) || undefined,
      errorMessage: text(err.message) || undefined,
    };
  } catch (error) {
    const errRec = record(error);
    const httpStatus = typeof errRec.status === 'number' ? errRec.status : undefined;
    const errorCode = text(errRec.code) || undefined;
    const errorMessage = error instanceof Error ? error.message : String(error ?? '');
    // Definite client/policy/epoch rejection -> never reconcile into admitted.
    if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429) {
      return {
        status: httpStatus === 409 && errorCode === 'revision_conflict' ? 'conflict' : 'rejected',
        errorCode,
        errorMessage,
      };
    }
    // Uncertain transport failure -> reconcile receipt instead of blind resend.
    try {
      const checked = await reconcileSwarmSessionReceipt(request, {
        sid: input.sid,
        commandId: input.commandId,
      }, input.writerEpoch);
      if (checked.status === 'accepted' || checked.status === 'completed') {
        return { status: 'admitted', receipt: checked.receipt, reconciled: true };
      }
      if (checked.status === 'rejected') {
        return { status: 'rejected', receipt: checked.receipt, reconciled: true, errorCode, errorMessage };
      }
      return { status: checked.status === 'pending' ? 'pending' : 'unknown', receipt: checked.receipt, reconciled: true, errorCode, errorMessage };
    } catch {
      return { status: 'unknown', errorCode, errorMessage };
    }
  }
}

export function parseSwarmCatalogWatchFrame(rawData: string, explicitEvent?: string): SwarmCatalogWatchFrame | null {
  let parsed: Row;
  try {
    parsed = record(JSON.parse(rawData));
  } catch {
    return null;
  }
  const kind = explicitEvent?.trim();
  if (kind === 'resync_required' || typeof parsed.reason === 'string') {
    return {
      event: 'resync_required',
      reason: text(parsed.reason) || 'resync_required',
      ...(typeof parsed.sinceRevision === 'number' ? { sinceRevision: parsed.sinceRevision } : {}),
      ...(typeof parsed.currentRevision === 'number' ? { currentRevision: parsed.currentRevision } : {}),
    };
  }
  if (kind === 'changed' || (typeof parsed.scope === 'string' && Array.isArray(parsed.keys))) {
    const vector: Record<string, number> = {};
    for (const [k, v] of Object.entries(record(parsed.vector))) {
      if (typeof v === 'number' && Number.isFinite(v)) vector[k] = v;
    }
    return {
      event: 'changed',
      scope: text(parsed.scope),
      revision: finiteNumber(parsed.revision),
      keys: Array.isArray(parsed.keys) ? parsed.keys.filter((k): k is string => typeof k === 'string') : [],
      vector,
    };
  }
  if (kind === 'ready' || typeof parsed.revision === 'number') {
    const coverage: Record<string, Record<string, number>> = {};
    for (const [scope, vec] of Object.entries(record(parsed.coverage))) {
      const inner: Record<string, number> = {};
      for (const [k, v] of Object.entries(record(vec))) {
        if (typeof v === 'number' && Number.isFinite(v)) inner[k] = v;
      }
      coverage[scope] = inner;
    }
    return {
      event: 'ready',
      revision: finiteNumber(parsed.revision),
      coverage,
    };
  }
  return null;
}

export function parseSwarmSessionWatchFrame(rawData: string, explicitEvent?: string): SwarmSessionWatchFrame | null {
  let parsed: Row;
  try {
    parsed = record(JSON.parse(rawData));
  } catch {
    return null;
  }
  const kind = explicitEvent?.trim();
  const sid = text(parsed.sid);
  if (kind === 'error' || (typeof parsed.code === 'string' && !sid)) {
    return {
      event: 'error',
      code: text(parsed.code) || 'watch_failed',
      message: text(parsed.message) || 'Session watch failed',
      liveState: parseLiveState(parsed.liveState),
    };
  }
  if (kind === 'epoch_changed' || 'currentEpoch' in parsed || 'previousEpoch' in parsed) {
    return {
      event: 'epoch_changed',
      sid,
      ...(typeof parsed.previousEpoch === 'number' ? { previousEpoch: parsed.previousEpoch } : {}),
      currentEpoch: typeof parsed.currentEpoch === 'number' ? parsed.currentEpoch : null,
      liveState: parseLiveState(parsed.liveState),
    };
  }
  if (kind === 'tail_resync' || parsed.reason === 'cursor_expired') {
    return {
      event: 'tail_resync',
      sid,
      writerEpoch: Math.max(1, Math.floor(finiteNumber(parsed.writerEpoch, 1))),
      ...(typeof parsed.afterEvent === 'number' ? { afterEvent: parsed.afterEvent } : {}),
      ...(typeof parsed.earliestSeq === 'number' ? { earliestSeq: parsed.earliestSeq } : {}),
      eventCut: typeof parsed.eventCut === 'number' ? parsed.eventCut : null,
      reason: text(parsed.reason) || 'cursor_expired',
    };
  }
  if (kind === 'snapshot' || Array.isArray(parsed.page)) {
    return {
      event: 'snapshot',
      sid,
      writerEpoch: Math.max(1, Math.floor(finiteNumber(parsed.writerEpoch, 1))),
      messages: parseSwarmTranscriptMessages(parsed.page),
      contentRevision: finiteNumber(parsed.contentRevision),
    };
  }
  if (kind === 'session_event' || (typeof parsed.type === 'string' && typeof parsed.seq === 'number')) {
    return {
      event: 'session_event',
      sid,
      writerEpoch: Math.max(1, Math.floor(finiteNumber(parsed.writerEpoch, 1))),
      source: text(parsed.source),
      seq: finiteNumber(parsed.seq),
      type: text(parsed.type),
      timestamp: finiteNumber(parsed.timestamp, Date.now()),
      properties: record(parsed.properties),
    };
  }
  if (kind === 'ready' || (sid && typeof parsed.eventCut === 'number')) {
    return {
      event: 'ready',
      ...(typeof parsed.nextPrompt === 'string' ? { nextPrompt: parsed.nextPrompt } : {}),
      sid,
      writerEpoch: Math.max(1, Math.floor(finiteNumber(parsed.writerEpoch, 1))),
      eventCut: finiteNumber(parsed.eventCut),
    };
  }
  return null;
}

export function subscribeSwarmGatewayStream(input: {
  scope: RuntimeScope;
  key: string;
  path: string;
  onData: (data: string, eventName?: string) => void;
  onReconnected?: () => void;
  onDisconnected?: (reason?: string) => void;
}): () => void {
  const expectedHost = runtimeScopeFrom(input.scope);
  if (!expectedHost || !host.available()) return () => {};
  let stopped = false;

  const matches = (env: Row): boolean => {
    if (stopped || env.key !== input.key) return false;
    try {
      const received = runtimeScopeFrom(env.expectedHost);
      return Boolean(received && sameRuntimeScope(received, expectedHost));
    } catch {
      return false;
    }
  };

  const handleFrame = (env: Row) => {
    if (!matches(env)) return;
    if (env.type === 'reconnected') {
      input.onReconnected?.();
      return;
    }
    if (typeof env.data === 'string') {
      input.onData(env.data, typeof env.event === 'string' ? env.event : undefined);
    }
  };

  const offEvent = host.on('runtime.event', payload => handleFrame(record(payload)));
  const offEvents = host.on('runtime.events', payload => {
    const env = record(payload);
    if (!Array.isArray(env.items)) return;
    for (const item of env.items) {
      if (typeof item === 'string') {
        handleFrame({ key: env.key, expectedHost: env.expectedHost, data: item });
      }
    }
  });
  const offDisconnected = host.on('runtime.disconnected', payload => {
    const env = record(payload);
    if (!matches(env)) return;
    input.onDisconnected?.(typeof env.reason === 'string' ? env.reason : undefined);
  });

  const started = native('runtime.stream', {
    expectedHost,
    key: input.key,
    path: input.path,
  });
  void started.catch(err => {
    if (!stopped) {
      input.onDisconnected?.(err instanceof Error ? err.message : 'stream_failed');
    }
  });

  return () => {
    if (stopped) return;
    stopped = true;
    offEvent();
    offEvents();
    offDisconnected();
    void started
      .then(() => native('runtime.stop', { key: input.key, expectedHost }))
      .catch(() => {});
  };
}

export { parseSwarmStatus };
