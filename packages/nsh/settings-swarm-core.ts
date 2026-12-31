import { isAgentHostAccess, type AgentHostAccess } from './desktop-host-profile-core';
import { text, type Row } from './model';
import {
  asRecord,
  createSettingsLaneOwner,
  settingsObject,
  type SettingsRequest,
  type SettingsRequestLane,
} from './settings-protocol';
import {
  extractMigrationFailureMessage,
  parseSwarmMigrationBaselineReport,
  parseSwarmMigrationCutoverResult,
  parseSwarmMigrationEnrollReport,
  parseSwarmMigrationImportPreview,
  parseSwarmMigrationImportReport,
  parseSwarmMigrationInventory,
  parseSwarmMigrationPreflight,
  parseSwarmMigrationRetireResult,
  parseSwarmMigrationStatus,
  type SwarmCutoverService,
  type SwarmInventoryScope,
  type SwarmMigrationBaselineReport,
  type SwarmMigrationCutoverResult,
  type SwarmMigrationEnrollReport,
  type SwarmMigrationEntryMode,
  type SwarmMigrationImportCategory,
  type SwarmMigrationImportPreview,
  type SwarmMigrationImportReport,
  type SwarmMigrationInventory,
  type SwarmMigrationPreflight,
  type SwarmMigrationRetireResult,
  type SwarmMigrationStatus,
} from './settings-swarm-migration-core';

export * from './settings-swarm-migration-core';

export type SwarmRequest = SettingsRequest;
export type SwarmTab = 'account' | 'services' | 'sync' | 'config';
export type SwarmSectionPhase = 'idle' | 'loading' | 'ready' | 'unavailable' | 'error';

/**
 * Matches packages/gateway/src/domains/swarm/permissions.ts:
 * catalog, folio, session, workspace, plugin, provider, worker, desktop, clipboard, usage, config, knowledge.
 */
export const SWARM_AUTHORIZABLE_SERVICES = [
  'catalog',
  'folio',
  'session',
  'workspace',
  'plugin',
  'provider',
  'worker',
  'desktop',
  'clipboard',
  'usage',
  'config',
  'knowledge',
] as const;

export type SwarmAuthorizedService = (typeof SWARM_AUTHORIZABLE_SERVICES)[number];

export type SwarmAccountState = 'signed_out' | 'pending' | 'active' | 'revoked' | 'expired' | 'rejected';

export type SwarmIdentity = {
  readonly issuerId: string;
  readonly accountId: string;
  readonly networkId: string;
  readonly appId: string;
  readonly deviceId: string;
  readonly instanceId: string;
};

export type SwarmAccountInfo = {
  readonly email?: string;
  readonly handle?: string;
  readonly displayName?: string;
  readonly issuerUrl?: string;
};

export type SwarmDevice = {
  readonly deviceId: string;
  readonly name: string;
  readonly online: boolean;
  readonly services: readonly string[];
  readonly access: AgentHostAccess;
  /** Preserves every saved service token returned by gateway (never drops unknown/new grants). */
  readonly allowedServices: readonly string[];
  readonly policyRevision: number;
  readonly approvalState: 'approved' | 'pending' | 'revoked';
  readonly platform?: string;
  readonly lastSeenAt?: number;
  readonly fingerprint?: string;
};

/** Matches YN-api.md JoinRequest returned by GET /api/yuri/swarm/account/pending and POST /account/signIn. */
export type SwarmPendingRequest = {
  readonly requestId: string;
  readonly appId: string;
  readonly networkId: string;
  readonly deviceIdentity: string;
  readonly displayName?: string;
  readonly expiresAt?: number;
};

/** One-time recovery credentials returned ONLY on POST /api/yuri/swarm/account/register. */
export type SwarmRecoveryCredentials = {
  readonly accountId: string;
  readonly networkId: string;
  readonly accountRecoveryKey: string;
  readonly membershipEpoch: number;
};

export type SwarmRegisterInput = {
  readonly accountId: string;
  readonly displayName?: string;
};

export type SwarmRegisterResult = {
  readonly state: 'active';
  readonly self?: SwarmIdentity;
  readonly membershipEpoch: number;
  readonly networkId: string;
  readonly accountRecoveryKey: string;
};

export type SwarmSignInInput = {
  readonly accountId: string;
  readonly networkId: string;
  readonly displayName?: string;
};

export type SwarmSignInResult = {
  readonly state: SwarmAccountState;
  readonly self?: SwarmIdentity;
  readonly membershipEpoch?: number;
  readonly joinRequest?: SwarmPendingRequest;
};

export type SwarmClaimDecisionResult = {
  readonly state: SwarmAccountState;
  readonly self?: SwarmIdentity;
  readonly membershipEpoch?: number;
};

export type SwarmRecoverInput = {
  readonly accountId: string;
  readonly networkId: string;
  readonly accountRecoveryKey: string;
  readonly expectedEpoch: number;
  readonly displayName?: string;
};

export type SwarmStatus = {
  readonly available: boolean;
  readonly connected: boolean;
  readonly workspaceReady: boolean;
  readonly accountState: SwarmAccountState;
  readonly membershipEpoch: number;
  readonly pendingCount: number;
  readonly self?: SwarmIdentity;
  readonly account?: SwarmAccountInfo;
  readonly devices: readonly SwarmDevice[];
  readonly reason?: string;
};

export type SwarmDevicePermissionPatch = {
  readonly access?: AgentHostAccess;
  readonly allowedServices?: readonly string[];
};

export type SwarmDevicePermissionResult = {
  readonly access: AgentHostAccess;
  readonly allowedServices: readonly string[];
  readonly policyRevision: number;
};

export type SwarmServiceHealth = 'healthy' | 'degraded' | 'unavailable' | 'unknown';
export type SwarmTransportKind = 'local' | 'direct' | 'relay' | 'udp' | 'unknown';

export type SwarmServiceOffer = {
  readonly service: string;
  readonly instanceId: string;
  readonly deviceId: string;
  readonly deviceName?: string;
  readonly revision: string;
  readonly health: SwarmServiceHealth;
  readonly transport: Exclude<SwarmTransportKind, 'udp'>;
  readonly latencyMs?: number;
  readonly expiresAt?: number;
};

export type SwarmTrafficSummary = {
  readonly activeStreams?: number;
  readonly bytesSent?: number;
  readonly bytesReceived?: number;
  readonly retransmits?: number;
};

export type SwarmTrafficEntry = {
  readonly callId: string;
  readonly operation: string;
  readonly sourceDevice: string;
  readonly targetDevice: string;
  readonly transport: SwarmTransportKind;
  readonly status: 'active' | 'completed' | 'failed' | 'unknown';
  readonly reason?: string;
  readonly bytesSent?: number;
  readonly bytesReceived?: number;
  readonly retransmits?: number;
  readonly firstByteMs?: number;
  readonly durationMs?: number;
  readonly startedAt?: number;
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
};

export type SwarmTrafficSnapshot = {
  readonly summary?: SwarmTrafficSummary;
  readonly entries: readonly SwarmTrafficEntry[];
};

export type SwarmSyncScopeStatus = {
  readonly scope: string;
  readonly label?: string;
  readonly state: 'synced' | 'syncing' | 'pending' | 'stale' | 'error';
  readonly appliedEntries?: number;
  readonly totalEntries?: number;
  readonly remainingBytes?: number;
  readonly vector?: Readonly<Record<string, number>>;
  readonly lastSyncedAt?: number;
  readonly reason?: string;
};

export type SwarmSyncStatus = {
  readonly state: 'idle' | 'syncing' | 'paused' | 'offline' | 'unavailable';
  readonly paused: boolean;
  readonly hosted: {
    readonly enabled: boolean;
    readonly confirmed: boolean;
    readonly estimatedBytes?: number;
    readonly hostedScopes: readonly string[];
  };
  readonly allowRelayTransit: boolean;
  readonly lastSyncedAt?: number;
  readonly missingSources: readonly string[];
  readonly scopes: readonly SwarmSyncScopeStatus[];
};

export type SwarmSyncTriggerResult = {
  readonly state: 'synced' | 'partial' | 'offline' | 'unknown';
  readonly peersAttempted: number;
  readonly peersSucceeded: number;
  readonly peersSkippedUnauthorized: number;
  readonly pushedOps: number;
  readonly pulledOps: number;
  readonly gaps: number;
};

export type SwarmSyncPolicyPatch = {
  readonly hostedEnabled?: boolean;
  readonly hostedConfirmed?: boolean;
  readonly allowRelayTransit?: boolean;
  readonly paused?: boolean;
};

export type SwarmConfigConflict = {
  readonly key: string;
  readonly section: string;
  readonly reason?: string;
};

export type SwarmConfigSyncState = 'synced' | 'applying' | 'degraded' | 'conflict' | 'unavailable' | 'unconfigured';

export type SwarmConfigSnapshot = {
  readonly fileName: string;
  readonly document: Record<string, unknown>;
  readonly content: string;
  readonly desiredRevision?: string;
  readonly appliedRevision?: string;
  readonly state: SwarmConfigSyncState;
  readonly reason?: string;
  readonly pendingRebuild: boolean;
  readonly lastError?: string;
  readonly servingInstances: readonly string[];
  readonly conflicts: readonly SwarmConfigConflict[];
};

export type SwarmProviderBinding = {
  readonly providerId: string;
  readonly baseURL: string;
  readonly secretRef: string | null;
  readonly credentialVersion: number;
  readonly bindingRevision: string;
  readonly bindingHash: string;
  readonly enabled: boolean;
  readonly suspended: boolean;
  readonly localAuthorized: boolean;
};

export type SwarmSecretMetadata = {
  readonly secretRef: string;
  readonly purpose: string;
  readonly credentialVersion: number;
  readonly hasLocalValue: boolean;
  readonly authorizedDevices: readonly string[];
  readonly bindingHash?: string;
  readonly updatedAt?: number;
};

export type SwarmProviderSecretEntry = {
  readonly secretRef: string;
  readonly providerIds: readonly string[];
  readonly baseURL?: string;
  readonly bindingHash?: string;
  readonly credentialVersion: number;
  readonly hasLocalValue: boolean;
  readonly authorizedDevices: readonly string[];
};

export type SwarmImportItem = {
  readonly id: string;
  readonly category: 'provider' | 'plugin' | 'agent' | 'skill' | 'command' | 'mcp' | 'preference';
  readonly name: string;
  readonly summary?: string;
  readonly stripsCredentials: boolean;
  readonly conflict: boolean;
  readonly warnings: readonly string[];
};

export type SwarmImportPreview = {
  readonly available: boolean;
  readonly sourceFiles: readonly string[];
  readonly items: readonly SwarmImportItem[];
};

export type SwarmSettingsState = {
  readonly statusPhase: SwarmSectionPhase;
  readonly status: SwarmStatus | null;
  readonly statusError: string;
  readonly pendingRequests: readonly SwarmPendingRequest[];
  readonly recoveryCredentials: SwarmRecoveryCredentials | null;
  readonly pendingJoinRequest: SwarmPendingRequest | null;
  readonly lastSignInOutcome: 'rejected' | 'expired' | null;
  readonly servicesPhase: SwarmSectionPhase;
  readonly services: readonly SwarmServiceOffer[];
  readonly trafficPhase: SwarmSectionPhase;
  readonly traffic: SwarmTrafficSnapshot | null;
  readonly syncPhase: SwarmSectionPhase;
  readonly sync: SwarmSyncStatus | null;
  readonly lastSyncTrigger: SwarmSyncTriggerResult | null;
  readonly configPhase: SwarmSectionPhase;
  readonly config: SwarmConfigSnapshot | null;
  readonly configProviders: readonly SwarmProviderBinding[];
  readonly configSecrets: readonly SwarmSecretMetadata[];
  readonly importPhase: SwarmSectionPhase;
  readonly importPreview: SwarmImportPreview | null;
  readonly migrationPhase: SwarmSectionPhase;
  readonly migration: SwarmMigrationStatus | null;
  readonly migrationImportPreview: SwarmMigrationImportPreview | null;
  readonly migrationPreflight: SwarmMigrationPreflight | null;
  readonly lastMigrationEnroll: SwarmMigrationEnrollReport | null;
  readonly lastMigrationBaseline: SwarmMigrationBaselineReport | null;
  readonly lastMigrationImport: SwarmMigrationImportReport | null;
  readonly lastMigrationRetire: SwarmMigrationRetireResult | null;
  readonly busyAction: string | null;
};

export type SwarmControllerDeps = {
  request: SwarmRequest;
  current: () => boolean;
  changed?: (state: SwarmSettingsState) => void;
};

const SHARED_CONFIG_SECTIONS = ['providers', 'plugins', 'agents', 'skills', 'commands', 'mcp', 'preferences'] as const;
const VALID_ACCOUNT_STATES: ReadonlySet<string> = new Set(['signed_out', 'pending', 'active', 'revoked', 'expired', 'rejected']);
const VALID_HEALTH: ReadonlySet<string> = new Set(['healthy', 'degraded', 'unavailable', 'unknown']);
const VALID_SERVICE_TRANSPORT: ReadonlySet<string> = new Set(['local', 'direct', 'relay', 'unknown']);
const VALID_TRAFFIC_TRANSPORT: ReadonlySet<string> = new Set(['local', 'direct', 'relay', 'udp', 'unknown']);
const VALID_TRAFFIC_STATUS: ReadonlySet<string> = new Set(['active', 'completed', 'failed', 'unknown']);
const VALID_SYNC_STATE: ReadonlySet<string> = new Set(['idle', 'syncing', 'paused', 'offline', 'unavailable']);
const VALID_SCOPE_STATE: ReadonlySet<string> = new Set(['synced', 'syncing', 'pending', 'stale', 'error']);
const VALID_CONFIG_STATE: ReadonlySet<string> = new Set(['synced', 'applying', 'degraded', 'conflict', 'unavailable', 'unconfigured']);
const VALID_IMPORT_CATEGORY: ReadonlySet<string> = new Set([
  'provider',
  'plugin',
  'agent',
  'skill',
  'command',
  'mcp',
  'preference',
]);

function optNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function optString(value: unknown): string | undefined {
  const s = text(value).trim();
  return s || undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const s = text(item).trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function rowArray(value: unknown): Row[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Row => Boolean(item) && typeof item === 'object' && !Array.isArray(item));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function emptySharedConfigDoc(): Record<string, unknown> {
  return {
    version: 1,
    providers: {},
    plugins: {},
    agents: {},
    skills: {},
    commands: {},
    mcp: {},
    preferences: {},
  };
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => stableSerialize(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableSerialize(v)}`).join(',')}}`;
}

/**
 * Strip JSONC comments and trailing commas outside string literals and parse a plain JSON object.
 * Returns null if invalid JSONC or not a plain object.
 */
export function parseJsoncObject(raw: string): Record<string, unknown> | null {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      if (i >= raw.length) return null;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }

  let clean = '';
  inString = false;
  escaped = false;
  for (let idx = 0; idx < out.length; idx += 1) {
    const ch = out[idx]!;
    if (inString) {
      clean += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      clean += ch;
      continue;
    }
    if (ch === ',') {
      let look = idx + 1;
      while (look < out.length && /\s/.test(out[look]!)) look += 1;
      if (out[look] === '}' || out[look] === ']') continue;
    }
    clean += ch;
  }

  try {
    const parsed: unknown = JSON.parse(clean);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function validateSwarmConfigJsonc(raw: string): boolean {
  return parseJsoncObject(raw) !== null;
}

/**
 * Compute exact section-level ConfigPatchChanges for POST /api/yuri/swarm/config/patch (YQ-api.md).
 * Deleted keys are marked with `null`; unchanged entries are omitted.
 */
export function diffSharedConfigPatch(
  previous: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, Record<string, unknown>> {
  const changes: Record<string, Record<string, unknown>> = {};
  for (const section of SHARED_CONFIG_SECTIONS) {
    const prevSec = isPlainObject(previous[section]) ? previous[section] : {};
    const nextSec = isPlainObject(next[section]) ? next[section] : {};
    const sectionDiff: Record<string, unknown> = {};
    const keys = new Set([...Object.keys(prevSec), ...Object.keys(nextSec)]);
    for (const key of keys) {
      const hadPrev = Object.hasOwn(prevSec, key);
      const hasNext = Object.hasOwn(nextSec, key);
      if (!hasNext && hadPrev) {
        sectionDiff[key] = null;
      } else if (hasNext && (!hadPrev || stableSerialize(prevSec[key]) !== stableSerialize(nextSec[key]))) {
        sectionDiff[key] = nextSec[key];
      }
    }
    if (Object.keys(sectionDiff).length > 0) {
      changes[section] = sectionDiff;
    }
  }
  return changes;
}

/**
 * Toggle a single service authorization while preserving all other saved grants
 * (including any future backend services unknown to older UI builds).
 * Enforces the desktop + clipboard dependency:
 * - Enabling 'clipboard' is only permitted when 'desktop' is already granted.
 * - Disabling 'desktop' also removes 'clipboard'.
 */
export function toggleAllowedServicePreservingExisting(
  current: readonly string[],
  service: string,
): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of current) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  const hasService = seen.has(service);
  if (service === 'clipboard' && !hasService && !seen.has('desktop')) {
    return normalized;
  }
  if (hasService) {
    return normalized.filter(item => {
      if (item === service) return false;
      if (service === 'desktop' && item === 'clipboard') return false;
      return true;
    });
  }
  return [...normalized, service];
}

function parseIdentity(value: unknown): SwarmIdentity | undefined {
  const raw = asRecord(value);
  const deviceId = optString(raw.deviceId);
  const instanceId = optString(raw.instanceId);
  const accountId = optString(raw.accountId);
  if (!deviceId && !instanceId && !accountId) return undefined;
  return {
    issuerId: text(raw.issuerId),
    accountId: text(raw.accountId),
    networkId: text(raw.networkId),
    appId: text(raw.appId),
    deviceId: text(raw.deviceId),
    instanceId: text(raw.instanceId),
  };
}

function parseJoinRequest(value: unknown): SwarmPendingRequest | undefined {
  const raw = asRecord(value);
  const requestId = optString(raw.requestId);
  const deviceIdentity = optString(raw.deviceIdentity) ?? optString(raw.deviceId);
  if (!requestId || !deviceIdentity) return undefined;
  return {
    requestId,
    appId: optString(raw.appId) ?? 'yuri',
    networkId: text(raw.networkId),
    deviceIdentity,
    displayName: optString(raw.displayName) ?? optString(raw.name),
    expiresAt: optNumber(raw.expiresAt),
  };
}

export function isSwarmUnavailableError(error: unknown): boolean {
  const row = asRecord(error);
  const status = optNumber(row.status);
  if (status === 404 || status === 501 || status === 503) return true;
  const code = text(row.code).toUpperCase();
  return (
    code === 'NOT_IMPLEMENTED' ||
    code === 'SWARM_UNAVAILABLE' ||
    code === 'UNAVAILABLE' ||
    code === 'WORKSPACE_UNAVAILABLE' ||
    code === 'NOT_FOUND'
  );
}

export function extractSwarmErrorMessage(error: unknown): string {
  const row = asRecord(error);
  const nestedError = asRecord(row.error);
  return (
    optString(nestedError.message) ??
    optString(row.message) ??
    (typeof row.error === 'string' ? row.error.trim() : '') ??
    (error instanceof Error ? error.message : '')
  );
}

export function parseSwarmStatus(value: unknown): SwarmStatus {
  const raw = settingsObject(value);
  const available = raw.available !== false;
  const connected = raw.connected === true;
  const workspaceReady = raw.workspaceReady === true;
  const self = parseIdentity(raw.self);
  const rawAccountState = text(raw.accountState);
  const accountState: SwarmAccountState = VALID_ACCOUNT_STATES.has(rawAccountState)
    ? (rawAccountState as SwarmAccountState)
    : connected
      ? 'active'
      : 'signed_out';
  const membershipEpoch = Math.max(0, Math.floor(optNumber(raw.membershipEpoch) ?? 0));
  const pendingCount = Math.max(0, Math.floor(optNumber(raw.pendingCount) ?? 0));

  const accountRaw = asRecord(raw.account);
  const account: SwarmAccountInfo | undefined =
    optString(accountRaw.email) || optString(accountRaw.handle) || optString(accountRaw.displayName) || optString(accountRaw.issuerUrl)
      ? {
          email: optString(accountRaw.email),
          handle: optString(accountRaw.handle),
          displayName: optString(accountRaw.displayName),
          issuerUrl: optString(accountRaw.issuerUrl),
        }
      : undefined;

  const devices: SwarmDevice[] = [];
  const seenDevices = new Set<string>();
  for (const item of rowArray(raw.devices)) {
    const deviceId = optString(item.deviceId);
    if (!deviceId) continue;
    const rawState = text(item.approvalState);
    if (item.pending === true || rawState === 'pending') continue;
    if (seenDevices.has(deviceId)) continue;
    seenDevices.add(deviceId);
    const rawAccess = item.access ?? item.agentAccess;
    const policyRevision = optNumber(item.policyRevision);
    devices.push({
      deviceId,
      name: optString(item.name) ?? deviceId,
      online: item.online === true,
      services: stringList(item.services),
      access: isAgentHostAccess(rawAccess) ? rawAccess : 'off',
      // Preserve every saved grant returned by the server.
      allowedServices: stringList(item.allowedServices),
      policyRevision: policyRevision !== undefined && policyRevision >= 0 ? Math.floor(policyRevision) : 0,
      approvalState: rawState === 'revoked' ? 'revoked' : 'approved',
      platform: optString(item.platform),
      lastSeenAt: optNumber(item.lastSeenAt),
      fingerprint: optString(item.fingerprint),
    });
  }

  return {
    available,
    connected,
    workspaceReady,
    accountState,
    membershipEpoch,
    pendingCount,
    self,
    account,
    devices,
    reason: optString(raw.reason),
  };
}

export function parseSwarmPendingRequests(value: unknown): SwarmPendingRequest[] {
  const raw = settingsObject(value);
  const out: SwarmPendingRequest[] = [];
  const seen = new Set<string>();
  for (const item of rowArray(raw.requests ?? raw.pendingRequests)) {
    const parsed = parseJoinRequest(item);
    if (!parsed || seen.has(parsed.requestId)) continue;
    seen.add(parsed.requestId);
    out.push(parsed);
  }
  return out;
}

export function parseSwarmPermissionResult(value: unknown): SwarmDevicePermissionResult {
  const raw = settingsObject(value);
  const access = isAgentHostAccess(raw.access) ? raw.access : 'off';
  const policyRevision = optNumber(raw.policyRevision);
  return {
    access,
    allowedServices: stringList(raw.allowedServices),
    policyRevision: policyRevision !== undefined && policyRevision >= 0 ? Math.floor(policyRevision) : 0,
  };
}

export function parseSwarmServices(value: unknown): SwarmServiceOffer[] {
  const raw = settingsObject(value);
  const list = rowArray(raw.services ?? raw.offers);
  const out: SwarmServiceOffer[] = [];
  for (const item of list) {
    const service = optString(item.service);
    const instanceId = optString(item.instanceId);
    const deviceId = optString(item.deviceId);
    if (!service || (!instanceId && !deviceId)) continue;
    const rawHealth = text(item.health);
    const rawTransport = text(item.transport);
    out.push({
      service,
      instanceId: instanceId ?? deviceId!,
      deviceId: deviceId ?? instanceId!,
      deviceName: optString(item.deviceName),
      revision: text(item.revision),
      health: VALID_HEALTH.has(rawHealth) ? (rawHealth as SwarmServiceHealth) : 'unknown',
      transport: VALID_SERVICE_TRANSPORT.has(rawTransport)
        ? (rawTransport as Exclude<SwarmTransportKind, 'udp'>)
        : 'unknown',
      latencyMs: optNumber(item.latencyMs),
      expiresAt: optNumber(item.expiresAt),
    });
  }
  return out;
}

function deriveServicesFromStatus(status: SwarmStatus): SwarmServiceOffer[] {
  const out: SwarmServiceOffer[] = [];
  const selfDeviceId = status.self?.deviceId;
  for (const device of status.devices) {
    for (const service of device.services) {
      out.push({
        service,
        instanceId: `${device.deviceId}:${service}`,
        deviceId: device.deviceId,
        deviceName: device.name,
        revision: '',
        health: device.online ? 'healthy' : 'unavailable',
        transport: device.deviceId === selfDeviceId ? 'local' : 'direct',
      });
    }
  }
  return out;
}

export function parseSwarmTraffic(value: unknown): SwarmTrafficSnapshot {
  const raw = settingsObject(value);
  const summaryRaw = asRecord(raw.summary);
  const hasExplicitSummary =
    optNumber(summaryRaw.activeStreams) !== undefined ||
    optNumber(summaryRaw.bytesSent) !== undefined ||
    optNumber(summaryRaw.bytesReceived) !== undefined ||
    optNumber(summaryRaw.retransmits) !== undefined;

  const entries: SwarmTrafficEntry[] = [];
  // Support both generic `{ entries }` and real YP `GET /api/yuri/swarm/provider/traffic` `{ records }`
  for (const item of rowArray(raw.entries ?? raw.records)) {
    const callId = optString(item.callId) ?? optString(item.requestId);
    const providerId = optString(item.providerId);
    const operation = optString(item.operation) ?? (providerId ? `provider:${providerId}` : undefined);
    if (!callId || !operation) continue;

    const rawTransport = text(item.transport);
    const rawStatus = text(item.status) || text(item.outcome);
    const normalizedStatus: SwarmTrafficEntry['status'] =
      rawStatus === 'succeeded'
        ? 'completed'
        : rawStatus === 'cancelled'
          ? 'failed'
          : VALID_TRAFFIC_STATUS.has(rawStatus)
            ? (rawStatus as SwarmTrafficEntry['status'])
            : 'unknown';

    const rawDetail = asRecord(item.detail);
    const detail: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(rawDetail)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') detail[k] = v;
    }
    if (providerId) detail.providerId = providerId;
    if (optString(item.selectionReason)) detail.selectionReason = optString(item.selectionReason)!;
    if (optString(item.errorCode)) detail.errorCode = optString(item.errorCode)!;
    if (optNumber(item.httpStatus) !== undefined) detail.httpStatus = optNumber(item.httpStatus)!;

    entries.push({
      callId,
      operation,
      sourceDevice: optString(item.sourceDevice) ?? optString(item.sourceInstanceId) ?? '',
      targetDevice: optString(item.targetDevice) ?? optString(item.targetInstanceId) ?? '',
      transport: VALID_TRAFFIC_TRANSPORT.has(rawTransport) ? (rawTransport as SwarmTransportKind) : 'unknown',
      status: normalizedStatus,
      reason: optString(item.reason) ?? optString(item.selectionReason),
      bytesSent: optNumber(item.bytesSent),
      bytesReceived: optNumber(item.bytesReceived),
      retransmits: optNumber(item.retransmits),
      firstByteMs: optNumber(item.firstByteMs),
      durationMs: optNumber(item.durationMs),
      startedAt: optNumber(item.startedAt),
      detail: Object.keys(detail).length > 0 ? detail : undefined,
    });
  }

  let summary: SwarmTrafficSummary | undefined;
  if (hasExplicitSummary) {
    summary = {
      activeStreams: optNumber(summaryRaw.activeStreams),
      bytesSent: optNumber(summaryRaw.bytesSent),
      bytesReceived: optNumber(summaryRaw.bytesReceived),
      retransmits: optNumber(summaryRaw.retransmits),
    };
  } else if (entries.length > 0) {
    summary = {
      activeStreams: entries.filter(e => e.status === 'active').length,
      bytesSent: entries.reduce((acc, e) => acc + (e.bytesSent ?? 0), 0),
      bytesReceived: entries.reduce((acc, e) => acc + (e.bytesReceived ?? 0), 0),
    };
  }

  return { summary, entries };
}

/**
 * Merge authoritative monitor `/api/yuri/swarm/traffic` snapshot with
 * `/api/yuri/swarm/provider/traffic` details so provider-specific routing/HTTP metadata
 * is preserved without losing monitor summary counters or non-provider entries.
 */
export function mergeSwarmTrafficSnapshots(
  primary: SwarmTrafficSnapshot | null,
  provider: SwarmTrafficSnapshot | null,
): SwarmTrafficSnapshot | null {
  if (!primary) return provider;
  if (!provider || provider.entries.length === 0) return primary;

  const providerByCallId = new Map<string, SwarmTrafficEntry>();
  for (const entry of provider.entries) {
    providerByCallId.set(entry.callId, entry);
  }

  const seenCallIds = new Set<string>();
  const mergedEntries: SwarmTrafficEntry[] = primary.entries.map(entry => {
    seenCallIds.add(entry.callId);
    const extra = providerByCallId.get(entry.callId);
    if (!extra) return entry;
    const detail =
      entry.detail || extra.detail
        ? { ...(extra.detail ?? {}), ...(entry.detail ?? {}) }
        : undefined;
    return {
      ...entry,
      reason: entry.reason ?? extra.reason,
      bytesSent: entry.bytesSent ?? extra.bytesSent,
      bytesReceived: entry.bytesReceived ?? extra.bytesReceived,
      firstByteMs: entry.firstByteMs ?? extra.firstByteMs,
      durationMs: entry.durationMs ?? extra.durationMs,
      startedAt: entry.startedAt ?? extra.startedAt,
      detail,
    };
  });

  for (const extra of provider.entries) {
    if (!seenCallIds.has(extra.callId)) {
      mergedEntries.push(extra);
    }
  }

  return {
    summary: primary.summary ?? provider.summary,
    entries: mergedEntries,
  };
}

export function parseSwarmSyncStatus(value: unknown): SwarmSyncStatus {
  const raw = settingsObject(value);
  const rawState = text(raw.state);
  const hostedRaw = asRecord(raw.hosted);
  const scopes: SwarmSyncScopeStatus[] = [];
  for (const item of rowArray(raw.scopes)) {
    const scope = optString(item.scope);
    if (!scope) continue;
    const scState = text(item.state);
    const rawVec = asRecord(item.vector);
    const vector: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawVec)) {
      if (typeof v === 'number' && Number.isFinite(v)) vector[k] = v;
    }
    scopes.push({
      scope,
      label: optString(item.label),
      state: VALID_SCOPE_STATE.has(scState) ? (scState as SwarmSyncScopeStatus['state']) : 'pending',
      appliedEntries: optNumber(item.appliedEntries),
      totalEntries: optNumber(item.totalEntries),
      remainingBytes: optNumber(item.remainingBytes),
      vector: Object.keys(vector).length > 0 ? vector : undefined,
      lastSyncedAt: optNumber(item.lastSyncedAt),
      reason: optString(item.reason),
    });
  }
  return {
    state: VALID_SYNC_STATE.has(rawState) ? (rawState as SwarmSyncStatus['state']) : 'idle',
    paused: raw.paused === true || rawState === 'paused',
    hosted: {
      enabled: hostedRaw.enabled === true,
      confirmed: hostedRaw.confirmed === true,
      estimatedBytes: optNumber(hostedRaw.estimatedBytes),
      hostedScopes: stringList(hostedRaw.hostedScopes),
    },
    allowRelayTransit: raw.allowRelayTransit !== false,
    lastSyncedAt: optNumber(raw.lastSyncedAt),
    missingSources: stringList(raw.missingSources),
    scopes,
  };
}

function parseSyncTriggerResult(value: unknown): SwarmSyncTriggerResult {
  const raw = settingsObject(value);
  const s = text(raw.state);
  const state: SwarmSyncTriggerResult['state'] =
    s === 'synced' || s === 'partial' || s === 'offline' ? s : 'unknown';
  return {
    state,
    peersAttempted: Math.max(0, Math.floor(optNumber(raw.peersAttempted) ?? 0)),
    peersSucceeded: Math.max(0, Math.floor(optNumber(raw.peersSucceeded) ?? 0)),
    peersSkippedUnauthorized: Math.max(0, Math.floor(optNumber(raw.peersSkippedUnauthorized) ?? 0)),
    pushedOps: Math.max(0, Math.floor(optNumber(raw.pushedOps) ?? 0)),
    pulledOps: Math.max(0, Math.floor(optNumber(raw.pulledOps) ?? 0)),
    gaps: Math.max(0, Math.floor(optNumber(raw.gaps) ?? 0)),
  };
}

export function parseSwarmConfigSnapshot(value: unknown): SwarmConfigSnapshot {
  const raw = settingsObject(value);
  const statusRaw = isPlainObject(raw.status) ? raw.status : raw;
  const rawState = text(statusRaw.state);
  const normalizedState: SwarmConfigSyncState =
    rawState === 'applied'
      ? 'synced'
      : rawState === 'syncing'
        ? 'applying'
        : rawState === 'error'
          ? 'degraded'
          : VALID_CONFIG_STATE.has(rawState)
            ? (rawState as SwarmConfigSyncState)
            : 'synced';

  const doc = isPlainObject(raw.config)
    ? raw.config
    : typeof raw.content === 'string'
      ? (parseJsoncObject(raw.content) ?? emptySharedConfigDoc())
      : emptySharedConfigDoc();

  const content =
    typeof raw.content === 'string'
      ? raw.content
      : `${JSON.stringify(doc, null, 2)}\n`;

  const conflicts: SwarmConfigConflict[] = [];
  for (const item of rowArray(raw.conflicts ?? statusRaw.conflicts)) {
    const key = optString(item.key) ?? optString(item.path) ?? optString(item.id);
    if (!key) continue;
    conflicts.push({
      key,
      section: optString(item.section) ?? key.split('.')[0] ?? 'shared',
      reason: optString(item.reason),
    });
  }

  const lastErrorRaw = asRecord(statusRaw.lastError);
  const lastError = optString(lastErrorRaw.message) ?? optString(statusRaw.lastError);

  return {
    fileName: optString(raw.fileName) ?? 'yuri.jsonc',
    document: doc,
    content,
    desiredRevision: optString(raw.desiredRevision) ?? optString(statusRaw.desiredRevision),
    appliedRevision: optString(raw.appliedRevision) ?? optString(statusRaw.appliedRevision),
    state: normalizedState,
    reason: optString(statusRaw.reason) ?? optString(raw.reason),
    pendingRebuild: statusRaw.pendingRebuild === true,
    lastError,
    servingInstances: stringList(statusRaw.servingInstances ?? raw.servingInstances),
    conflicts,
  };
}

export function parseSwarmConfigProviders(value: unknown): SwarmProviderBinding[] {
  const raw = settingsObject(value);
  const out: SwarmProviderBinding[] = [];
  for (const item of rowArray(raw.providers)) {
    const providerId = optString(item.providerId);
    const baseURL = optString(item.baseURL);
    if (!providerId || !baseURL) continue;
    const apiKeyRaw = asRecord(item.apiKey);
    const secretRef = optString(item.secretRef) ?? optString(apiKeyRaw.secretRef) ?? null;
    out.push({
      providerId,
      baseURL,
      secretRef,
      credentialVersion: Math.max(0, Math.floor(optNumber(item.credentialVersion) ?? 0)),
      bindingRevision: text(item.bindingRevision),
      bindingHash: text(item.bindingHash),
      enabled: item.enabled !== false,
      suspended: item.suspended === true,
      localAuthorized: item.localAuthorized === true,
    });
  }
  return out;
}

export function parseSwarmConfigSecrets(value: unknown): SwarmSecretMetadata[] {
  const raw = settingsObject(value);
  const out: SwarmSecretMetadata[] = [];
  const seen = new Set<string>();
  for (const item of rowArray(raw.secrets)) {
    const secretRef = optString(item.secretRef);
    if (!secretRef || seen.has(secretRef)) continue;
    seen.add(secretRef);
    out.push({
      secretRef,
      purpose: optString(item.purpose) ?? 'provider',
      credentialVersion: Math.max(0, Math.floor(optNumber(item.credentialVersion) ?? 0)),
      hasLocalValue: item.hasLocalValue === true,
      authorizedDevices: stringList(item.authorizedDevices),
      bindingHash: optString(item.bindingHash),
      updatedAt: optNumber(item.updatedAt),
    });
  }
  return out;
}

/**
 * Combine declared Provider bindings (from GET /config/providers) with local secret metadata
 * (from GET /config/secrets) keyed by secretRef. Never includes or accepts plaintext secret display.
 */
export function buildSwarmProviderSecretEntries(
  providers: readonly SwarmProviderBinding[],
  secrets: readonly SwarmSecretMetadata[],
): SwarmProviderSecretEntry[] {
  const byRef = new Map<
    string,
    {
      secretRef: string;
      providerIds: string[];
      baseURL?: string;
      bindingHash?: string;
      credentialVersion: number;
      hasLocalValue: boolean;
      authorizedDevices: readonly string[];
    }
  >();

  for (const secret of secrets) {
    byRef.set(secret.secretRef, {
      secretRef: secret.secretRef,
      providerIds: [],
      bindingHash: secret.bindingHash,
      credentialVersion: secret.credentialVersion,
      hasLocalValue: secret.hasLocalValue,
      authorizedDevices: secret.authorizedDevices,
    });
  }

  for (const provider of providers) {
    if (!provider.secretRef) continue;
    const existing = byRef.get(provider.secretRef);
    if (existing) {
      if (!existing.providerIds.includes(provider.providerId)) {
        existing.providerIds.push(provider.providerId);
      }
      if (!existing.baseURL) existing.baseURL = provider.baseURL;
      if (provider.bindingHash) existing.bindingHash = provider.bindingHash;
      if (provider.credentialVersion > existing.credentialVersion) {
        existing.credentialVersion = provider.credentialVersion;
      }
    } else {
      byRef.set(provider.secretRef, {
        secretRef: provider.secretRef,
        providerIds: [provider.providerId],
        baseURL: provider.baseURL,
        bindingHash: provider.bindingHash || undefined,
        credentialVersion: provider.credentialVersion,
        hasLocalValue: false,
        authorizedDevices: [],
      });
    }
  }

  return [...byRef.values()].sort((a, b) => a.secretRef.localeCompare(b.secretRef));
}

export function parseSwarmImportPreview(value: unknown): SwarmImportPreview {
  const raw = settingsObject(value);
  const items: SwarmImportItem[] = [];
  for (const item of rowArray(raw.items)) {
    const id = optString(item.id);
    const kind = text(item.kind) || text(item.category);
    if (!id || !VALID_IMPORT_CATEGORY.has(kind)) continue;
    const stripped = stringList(item.strippedSecretFields);
    const name = optString(item.name) ?? id.replace(/^native:[^:]+:/, '');
    const sourcePath = optString(item.sourcePath);
    const summary = optString(item.summary) ?? sourcePath;
    items.push({
      id,
      category: kind as SwarmImportItem['category'],
      name,
      summary,
      stripsCredentials: item.stripsCredentials === true || stripped.length > 0,
      conflict: item.conflict === true || Boolean(optString(item.duplicateOf)),
      warnings: stringList(item.warnings),
    });
  }
  const sourceFiles = stringList(raw.sourceFiles);
  if (sourceFiles.length === 0 && optString(raw.sourceFile)) {
    sourceFiles.push(optString(raw.sourceFile)!);
  }
  return {
    available: raw.available !== false,
    sourceFiles,
    items,
  };
}

export function formatSwarmBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

export function swarmTabForTarget(target?: string): SwarmTab | null {
  if (!target) return null;
  if (target === 'swarm.account' || target === 'swarm.devices' || target === 'swarm.migration') return 'account';
  if (target === 'swarm.services' || target === 'swarm.traffic') return 'services';
  if (target === 'swarm.sync') return 'sync';
  if (target === 'swarm.config') return 'config';
  return null;
}

function nextOperationId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now()}-${rand}`;
}

function initialSwarmState(): SwarmSettingsState {
  return {
    statusPhase: 'idle',
    status: null,
    statusError: '',
    pendingRequests: [],
    recoveryCredentials: null,
    pendingJoinRequest: null,
    lastSignInOutcome: null,
    servicesPhase: 'idle',
    services: [],
    trafficPhase: 'idle',
    traffic: null,
    syncPhase: 'idle',
    sync: null,
    lastSyncTrigger: null,
    configPhase: 'idle',
    config: null,
    configProviders: [],
    configSecrets: [],
    importPhase: 'idle',
    importPreview: null,
    migrationPhase: 'idle',
    migration: null,
    migrationImportPreview: null,
    migrationPreflight: null,
    lastMigrationEnroll: null,
    lastMigrationBaseline: null,
    lastMigrationImport: null,
    lastMigrationRetire: null,
    busyAction: null,
  };
}

export function createSwarmSettingsController(deps: SwarmControllerDeps) {
  const transport = createSettingsLaneOwner(deps.request, deps.current);
  let state: SwarmSettingsState = initialSwarmState();
  let changed = deps.changed;
  let disposed = false;

  const emit = (patch: Partial<SwarmSettingsState>) => {
    if (disposed) return;
    state = { ...state, ...patch };
    changed?.(state);
  };

  const captureLane = (): SettingsRequestLane | null => {
    if (disposed) return null;
    const lane = transport.capture();
    return lane?.current() ? lane : null;
  };

  async function refreshPendingRequests(lane: SettingsRequestLane, connected: boolean) {
    if (!connected) {
      emit({ pendingRequests: [] });
      return;
    }
    try {
      const raw = await lane.request('/api/yuri/swarm/account/pending');
      if (!lane.current()) return;
      emit({ pendingRequests: parseSwarmPendingRequests(raw) });
    } catch {
      if (!lane.current()) return;
      emit({ pendingRequests: [] });
    }
  }

  async function refreshStatus(attempt = 0) {
    const lane = captureLane();
    if (!lane) return;
    if (attempt === 0) emit({ statusPhase: 'loading', statusError: '' });
    let parsed: SwarmStatus | null = null;
    try {
      const raw = await lane.request('/api/yuri/swarm/status');
      if (!lane.current()) return;
      parsed = parseSwarmStatus(raw);
    } catch (error) {
      if (!lane.current()) return;
      if (optNumber(asRecord(error).status) === 409 && attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 120));
        if (!lane.current()) return;
        return refreshStatus(attempt + 1);
      }
      if (isSwarmUnavailableError(error)) {
        emit({ statusPhase: 'unavailable', status: null, statusError: '', pendingRequests: [] });
      } else {
        emit({
          statusPhase: 'error',
          statusError: extractSwarmErrorMessage(error) || 'Failed to load swarm status',
        });
      }
      return;
    }
    emit({
      statusPhase: parsed.available ? 'ready' : 'unavailable',
      status: parsed,
      statusError: parsed.available ? '' : (parsed.reason ?? ''),
      ...(parsed.connected ? { pendingJoinRequest: null, lastSignInOutcome: null } : {}),
    });
    await refreshPendingRequests(lane, parsed.connected);
  }

  async function refreshServices() {
    const lane = captureLane();
    if (!lane) return;
    emit({ servicesPhase: 'loading' });
    try {
      const raw = await lane.request('/api/yuri/swarm/services');
      if (!lane.current()) return;
      emit({ servicesPhase: 'ready', services: parseSwarmServices(raw) });
    } catch (error) {
      if (!lane.current()) return;
      if (isSwarmUnavailableError(error)) {
        if (state.status?.available && state.status.connected) {
          emit({ servicesPhase: 'ready', services: deriveServicesFromStatus(state.status) });
        } else {
          emit({ servicesPhase: 'unavailable', services: [] });
        }
      } else {
        emit({ servicesPhase: 'error' });
      }
    }
  }

  async function refreshTraffic() {
    const lane = captureLane();
    if (!lane) return;
    emit({ trafficPhase: 'loading' });

    const [monitorRes, providerRes] = await Promise.allSettled([
      lane.request('/api/yuri/swarm/traffic'),
      lane.request('/api/yuri/swarm/provider/traffic'),
    ]);
    if (!lane.current()) return;

    const monitorSnapshot =
      monitorRes.status === 'fulfilled' ? parseSwarmTraffic(monitorRes.value) : null;
    const providerSnapshot =
      providerRes.status === 'fulfilled' ? parseSwarmTraffic(providerRes.value) : null;

    const merged = mergeSwarmTrafficSnapshots(monitorSnapshot, providerSnapshot);
    if (merged) {
      emit({ trafficPhase: 'ready', traffic: merged });
      return;
    }

    const monitorUnavailable =
      monitorRes.status === 'rejected' && isSwarmUnavailableError(monitorRes.reason);
    const providerUnavailable =
      providerRes.status === 'rejected' && isSwarmUnavailableError(providerRes.reason);
    emit({
      trafficPhase: monitorUnavailable && providerUnavailable ? 'unavailable' : 'error',
      traffic: null,
    });
  }

  async function refreshSync() {
    const lane = captureLane();
    if (!lane) return;
    emit({ syncPhase: 'loading' });
    try {
      const raw = await lane.request('/api/yuri/swarm/sync/status');
      if (!lane.current()) return;
      const parsed = parseSwarmSyncStatus(raw);
      emit({ syncPhase: parsed.state === 'unavailable' ? 'unavailable' : 'ready', sync: parsed });
    } catch (error) {
      if (!lane.current()) return;
      emit({ syncPhase: isSwarmUnavailableError(error) ? 'unavailable' : 'error', sync: null });
    }
  }

  async function refreshConfigSecrets(lane: SettingsRequestLane) {
    const [providersRes, secretsRes] = await Promise.allSettled([
      lane.request('/api/yuri/swarm/config/providers'),
      lane.request('/api/yuri/swarm/config/secrets'),
    ]);
    if (!lane.current()) return;
    emit({
      ...(providersRes.status === 'fulfilled'
        ? { configProviders: parseSwarmConfigProviders(providersRes.value) }
        : {}),
      ...(secretsRes.status === 'fulfilled'
        ? { configSecrets: parseSwarmConfigSecrets(secretsRes.value) }
        : {}),
    });
  }

  async function refreshConfig() {
    const lane = captureLane();
    if (!lane) return;
    emit({ configPhase: 'loading' });
    try {
      const raw = await lane.request('/api/yuri/swarm/config');
      if (!lane.current()) return;
      const parsed = parseSwarmConfigSnapshot(raw);
      emit({ configPhase: parsed.state === 'unavailable' ? 'unavailable' : 'ready', config: parsed });
      if (parsed.state !== 'unavailable') {
        await refreshConfigSecrets(lane);
      }
      return;
    } catch (error) {
      if (!lane.current()) return;
      if (!isSwarmUnavailableError(error)) {
        emit({ configPhase: 'error' });
        return;
      }
    }
    try {
      const raw = await lane.request('/api/yuri/swarm/config/status');
      if (!lane.current()) return;
      const parsed = parseSwarmConfigSnapshot(raw);
      emit({ configPhase: parsed.state === 'unavailable' ? 'unavailable' : 'ready', config: parsed });
      if (parsed.state !== 'unavailable') {
        await refreshConfigSecrets(lane);
      }
    } catch (error) {
      if (!lane.current()) return;
      emit({
        configPhase: isSwarmUnavailableError(error) ? 'unavailable' : 'error',
        config: null,
        configProviders: [],
        configSecrets: [],
      });
    }
  }

  async function refreshMigration() {
    const lane = captureLane();
    if (!lane) return;
    emit({ migrationPhase: 'loading' });
    try {
      const raw = await lane.request('/api/yuri/swarm/migration/status');
      if (!lane.current()) return;
      emit({ migrationPhase: 'ready', migration: parseSwarmMigrationStatus(raw) });
    } catch (error) {
      if (!lane.current()) return;
      emit({
        migrationPhase: isSwarmUnavailableError(error) ? 'unavailable' : 'error',
        migration: null,
      });
    }
  }

  async function refreshAll() {
    await refreshStatus();
    await Promise.allSettled([
      refreshServices(),
      refreshTraffic(),
      refreshSync(),
      refreshConfig(),
      refreshMigration(),
    ]);
  }

  async function withAction<T>(actionId: string, work: (lane: SettingsRequestLane) => Promise<T>): Promise<T> {
    if (state.busyAction) throw new Error('ACTION_IN_PROGRESS');
    const lane = captureLane();
    if (!lane) throw new Error('Runtime changed');
    emit({ busyAction: actionId });
    try {
      return await work(lane);
    } finally {
      if (state.busyAction === actionId) emit({ busyAction: null });
    }
  }

  async function register(input: SwarmRegisterInput): Promise<SwarmRegisterResult> {
    const accountId = input.accountId.trim();
    if (!accountId) throw new Error('ACCOUNT_ID_REQUIRED');
    const body: Record<string, unknown> = { accountId };
    if (input.displayName?.trim()) body.displayName = input.displayName.trim();

    const result = await withAction('account:register', async lane => {
      const raw = settingsObject(await lane.request('/api/yuri/swarm/account/register', 'POST', body));
      const self = parseIdentity(raw.self);
      const networkId = optString(raw.networkId) ?? self?.networkId ?? '';
      const accountRecoveryKey = optString(raw.accountRecoveryKey) ?? '';
      const membershipEpoch = Math.max(0, Math.floor(optNumber(raw.membershipEpoch) ?? 1));
      if (lane.current() && accountRecoveryKey) {
        emit({
          recoveryCredentials: {
            accountId: self?.accountId || accountId,
            networkId,
            accountRecoveryKey,
            membershipEpoch,
          },
          pendingJoinRequest: null,
          lastSignInOutcome: null,
        });
      }
      return {
        state: 'active' as const,
        self,
        membershipEpoch,
        networkId,
        accountRecoveryKey,
      };
    });
    await refreshAll();
    return result;
  }

  function acknowledgeRecoveryCredentials() {
    emit({ recoveryCredentials: null });
  }

  async function signIn(input: SwarmSignInInput): Promise<SwarmSignInResult> {
    const accountId = input.accountId.trim();
    if (!accountId) throw new Error('ACCOUNT_ID_REQUIRED');
    const networkId = input.networkId.trim();
    if (!networkId) throw new Error('NETWORK_ID_REQUIRED');
    const body: Record<string, unknown> = { accountId, networkId };
    if (input.displayName?.trim()) body.displayName = input.displayName.trim();

    const result = await withAction('account:signIn', async lane => {
      const raw = settingsObject(await lane.request('/api/yuri/swarm/account/signIn', 'POST', body));
      const rawState = text(raw.state);
      const nextState: SwarmAccountState = VALID_ACCOUNT_STATES.has(rawState)
        ? (rawState as SwarmAccountState)
        : 'pending';
      const joinRequest = parseJoinRequest(raw.joinRequest);
      const self = parseIdentity(raw.self);
      const membershipEpoch = optNumber(raw.membershipEpoch);
      if (lane.current()) {
        if (nextState === 'pending' && joinRequest) {
          emit({ pendingJoinRequest: joinRequest, lastSignInOutcome: null });
        } else if (nextState === 'rejected' || nextState === 'expired') {
          emit({ pendingJoinRequest: null, lastSignInOutcome: nextState });
        } else if (nextState === 'active') {
          emit({ pendingJoinRequest: null, lastSignInOutcome: null });
        }
      }
      return { state: nextState, self, membershipEpoch, joinRequest };
    });
    if (result.state === 'active') {
      await refreshAll();
    } else {
      await refreshStatus();
    }
    return result;
  }

  async function claimDecision(joinRequestId?: string): Promise<SwarmClaimDecisionResult> {
    const id = (joinRequestId ?? state.pendingJoinRequest?.requestId ?? '').trim();
    if (!id) throw new Error('JOIN_REQUEST_ID_REQUIRED');
    const result = await withAction('account:claimDecision', async lane => {
      const raw = settingsObject(
        await lane.request('/api/yuri/swarm/account/claimDecision', 'POST', { joinRequestId: id }),
      );
      const rawState = text(raw.state);
      const nextState: SwarmAccountState = VALID_ACCOUNT_STATES.has(rawState)
        ? (rawState as SwarmAccountState)
        : 'pending';
      const self = parseIdentity(raw.self);
      const membershipEpoch = optNumber(raw.membershipEpoch);
      if (lane.current()) {
        if (nextState === 'active') {
          emit({ pendingJoinRequest: null, lastSignInOutcome: null });
        } else if (nextState === 'rejected' || nextState === 'expired') {
          emit({ pendingJoinRequest: null, lastSignInOutcome: nextState });
        }
      }
      return { state: nextState, self, membershipEpoch };
    });
    if (result.state === 'active') {
      await refreshAll();
    }
    return result;
  }

  function clearPendingJoinRequest() {
    emit({ pendingJoinRequest: null, lastSignInOutcome: null });
  }

  async function recover(input: SwarmRecoverInput) {
    const accountId = input.accountId.trim();
    if (!accountId) throw new Error('ACCOUNT_ID_REQUIRED');
    const networkId = input.networkId.trim();
    if (!networkId) throw new Error('NETWORK_ID_REQUIRED');
    const accountRecoveryKey = input.accountRecoveryKey.trim();
    if (!accountRecoveryKey) throw new Error('RECOVERY_KEY_REQUIRED');
    if (!Number.isSafeInteger(input.expectedEpoch) || input.expectedEpoch < 0) {
      throw new Error('EXPECTED_EPOCH_REQUIRED');
    }
    const body: Record<string, unknown> = {
      accountId,
      networkId,
      accountRecoveryKey,
      expectedEpoch: input.expectedEpoch,
    };
    if (input.displayName?.trim()) body.displayName = input.displayName.trim();

    await withAction('account:recover', async lane => {
      await lane.request('/api/yuri/swarm/account/recover', 'POST', body);
      if (lane.current()) {
        emit({ pendingJoinRequest: null, lastSignInOutcome: null });
      }
    });
    await refreshAll();
  }

  async function signOut(confirmRecoveryOrTransfer = true) {
    await withAction('account:signOut', async lane => {
      await lane.request('/api/yuri/swarm/account/signOut', 'POST', {
        confirmRecoveryOrTransfer,
      });
      if (lane.current()) {
        emit({
          recoveryCredentials: null,
          pendingJoinRequest: null,
          lastSignInOutcome: null,
          pendingRequests: [],
          lastSyncTrigger: null,
        });
      }
    });
    await refreshAll();
  }

  async function approveJoinRequest(joinRequestId: string, allowedServices?: readonly string[]) {
    const expectedEpoch = state.status?.membershipEpoch ?? 0;
    try {
      await withAction(`approve:${joinRequestId}`, async lane => {
        await lane.request('/api/yuri/swarm/account/approve', 'POST', {
          joinRequestId,
          expectedEpoch,
          ...(allowedServices ? { allowedServices: [...allowedServices] } : {}),
        });
      });
      await refreshAll();
    } catch (error) {
      if (optNumber(asRecord(error).status) === 409) {
        void refreshStatus();
      }
      throw error;
    }
  }

  async function rejectJoinRequest(joinRequestId: string) {
    const expectedEpoch = state.status?.membershipEpoch ?? 0;
    try {
      await withAction(`reject:${joinRequestId}`, async lane => {
        await lane.request('/api/yuri/swarm/account/reject', 'POST', {
          joinRequestId,
          expectedEpoch,
        });
      });
      await refreshStatus();
    } catch (error) {
      if (optNumber(asRecord(error).status) === 409) {
        void refreshStatus();
      }
      throw error;
    }
  }

  async function revokeDevice(targetDeviceId: string) {
    const expectedEpoch = state.status?.membershipEpoch ?? 0;
    try {
      await withAction(`revoke:${targetDeviceId}`, async lane => {
        await lane.request('/api/yuri/swarm/account/revoke', 'POST', {
          targetDeviceId,
          expectedEpoch,
        });
      });
      await refreshAll();
    } catch (error) {
      if (optNumber(asRecord(error).status) === 409) {
        void refreshStatus();
      }
      throw error;
    }
  }

  async function updateDevicePermission(deviceId: string, patch: SwarmDevicePermissionPatch): Promise<SwarmDevicePermissionResult> {
    const existing = state.status?.devices.find(device => device.deviceId === deviceId);
    const expectedRevision = existing?.policyRevision ?? 0;
    const access = patch.access ?? existing?.access ?? 'off';
    const allowedServices = patch.allowedServices
      ? [...patch.allowedServices]
      : [...(existing?.allowedServices ?? [])];
    try {
      return await withAction(`permission:${deviceId}`, async lane => {
        const raw = await lane.request('/api/yuri/swarm/permissions', 'PATCH', {
          deviceId,
          expectedRevision,
          access,
          allowedServices,
        });
        const saved = parseSwarmPermissionResult(raw);
        if (lane.current() && state.status) {
          emit({
            status: {
              ...state.status,
              devices: state.status.devices.map(device =>
                device.deviceId === deviceId
                  ? {
                      ...device,
                      access: saved.access,
                      allowedServices: saved.allowedServices,
                      policyRevision: saved.policyRevision,
                    }
                  : device,
              ),
            },
          });
        }
        return saved;
      });
    } catch (error) {
      if (optNumber(asRecord(error).status) === 409) {
        void refreshStatus();
      }
      throw error;
    }
  }

  async function updateSyncPolicy(patch: SwarmSyncPolicyPatch) {
    await withAction('sync:policy', async lane => {
      await lane.request('/api/yuri/swarm/sync/policy', 'PUT', patch);
    });
    await refreshSync();
  }

  async function triggerSync(scope?: string): Promise<SwarmSyncTriggerResult> {
    const result = await withAction(scope ? `sync:trigger:${scope}` : 'sync:trigger', async lane => {
      const raw = await lane.request('/api/yuri/swarm/sync/trigger', 'POST', scope ? { scope } : {});
      const parsed = parseSyncTriggerResult(raw);
      if (lane.current()) emit({ lastSyncTrigger: parsed });
      return parsed;
    });
    await refreshSync();
    return result;
  }

  async function saveConfig(content: string): Promise<SwarmConfigSnapshot> {
    const parsedDoc = parseJsoncObject(content);
    if (!parsedDoc) throw new Error('INVALID_JSONC');
    const prevDoc = state.config?.document ?? emptySharedConfigDoc();
    const changes = diffSharedConfigPatch(prevDoc, parsedDoc);
    if (Object.keys(changes).length === 0) {
      if (state.config) return state.config;
      throw new Error('NO_CONFIG_CHANGES');
    }
    const baseRevision = state.config?.appliedRevision ?? state.config?.desiredRevision;
    const operationId = nextOperationId('cfg');
    try {
      await withAction('config:save', async lane => {
        const res = settingsObject(
          await lane.request('/api/yuri/swarm/config/patch', 'POST', {
            scope: 'shared',
            ...(baseRevision ? { baseRevision } : {}),
            operationId,
            source: 'ui',
            changes,
          }),
        );
        if (res.ok === false) {
          const err = asRecord(res.error);
          throw new Error(optString(err.message) ?? 'Config patch rejected');
        }
      });
      await refreshConfig();
      if (state.config) return state.config;
      return parseSwarmConfigSnapshot({ config: parsedDoc });
    } catch (error) {
      if (optNumber(asRecord(error).status) === 409) {
        void refreshConfig();
      }
      throw error;
    }
  }

  async function reconcileConfigFile() {
    await withAction('config:reconcile', async lane => {
      await lane.request('/api/yuri/swarm/config/file/reconcile', 'POST', {});
    });
    await refreshConfig();
  }

  async function resolveConfigConflict(key: string, resolution: 'keep_first' | 'keep_second' | 'disable') {
    const operationId = nextOperationId('conflict');
    await withAction(`config:conflict:${key}`, async lane => {
      await lane.request('/api/yuri/swarm/config/conflicts/resolve', 'POST', {
        key,
        resolution,
        operationId,
      });
    });
    await refreshConfig();
  }

  async function putConfigSecret(input: {
    readonly secretRef: string;
    readonly value: string;
    readonly providerId?: string;
  }) {
    const secretRef = input.secretRef.trim();
    if (!secretRef) throw new Error('SECRET_REF_REQUIRED');
    if (!input.value) throw new Error('SECRET_VALUE_REQUIRED');
    await withAction(`config:secret:put:${secretRef}`, async lane => {
      await lane.request('/api/yuri/swarm/config/secrets', 'POST', {
        secretRef,
        value: input.value,
        ...(input.providerId?.trim() ? { providerId: input.providerId.trim() } : {}),
      });
    });
    const lane = captureLane();
    if (lane) await refreshConfigSecrets(lane);
  }

  async function setSecretDeviceGrant(input: {
    readonly secretRef: string;
    readonly deviceId: string;
    readonly granted: boolean;
    readonly bindingHash?: string;
  }) {
    const secretRef = input.secretRef.trim();
    const deviceId = input.deviceId.trim();
    if (!secretRef || !deviceId) throw new Error('SECRET_GRANT_INVALID');
    await withAction(`config:secret:grant:${secretRef}:${deviceId}`, async lane => {
      await lane.request(
        '/api/yuri/swarm/config/secrets/grants',
        'POST',
        input.granted
          ? {
              secretRef,
              deviceId,
              ...(input.bindingHash?.trim() ? { bindingHash: input.bindingHash.trim() } : {}),
            }
          : {
              secretRef,
              deviceId,
              action: 'revoke',
            },
      );
    });
    const lane = captureLane();
    if (lane) await refreshConfigSecrets(lane);
  }

  async function loadImportPreview() {
    const lane = captureLane();
    if (!lane) return;
    emit({ importPhase: 'loading' });
    try {
      const raw = await lane.request('/api/yuri/swarm/config/native-import/preview');
      if (!lane.current()) return;
      const parsed = parseSwarmImportPreview(raw);
      emit({
        importPhase: parsed.available ? 'ready' : 'unavailable',
        importPreview: parsed,
      });
    } catch (error) {
      if (!lane.current()) return;
      emit({ importPhase: isSwarmUnavailableError(error) ? 'unavailable' : 'error' });
    }
  }

  async function applyImport(itemIds: readonly string[]) {
    if (!itemIds.length) return;
    const operationId = nextOperationId('import');
    await withAction('config:import', async lane => {
      await lane.request('/api/yuri/swarm/config/native-import/apply', 'POST', {
        itemIds: [...itemIds],
        operationId,
      });
    });
    await Promise.allSettled([refreshConfig(), loadImportPreview()]);
  }

  async function runMigrationInventory(scopes?: readonly SwarmInventoryScope[]): Promise<SwarmMigrationInventory> {
    const result = await withAction('migration:inventory', async lane => {
      const raw = await lane.request(
        '/api/yuri/swarm/migration/inventory',
        'POST',
        scopes?.length ? { scopes: [...scopes] } : {},
      );
      const parsed = parseSwarmMigrationInventory(raw);
      if (!parsed) throw new Error('Invalid migration inventory response');
      return parsed;
    });
    await refreshMigration();
    return result;
  }

  async function runMigrationEnroll(retryFrozen = false): Promise<SwarmMigrationEnrollReport> {
    const result = await withAction('migration:enroll', async lane => {
      const raw = await lane.request(
        '/api/yuri/swarm/migration/enroll',
        'POST',
        retryFrozen ? { retryFrozen: true } : {},
      );
      const parsed = parseSwarmMigrationEnrollReport(raw);
      if (lane.current()) emit({ lastMigrationEnroll: parsed });
      return parsed;
    });
    await refreshMigration();
    return result;
  }

  async function runMigrationBaseline(resume = true): Promise<SwarmMigrationBaselineReport> {
    const result = await withAction('migration:baseline', async lane => {
      const raw = await lane.request('/api/yuri/swarm/migration/baseline', 'POST', { resume });
      const parsed = parseSwarmMigrationBaselineReport(raw);
      if (lane.current()) emit({ lastMigrationBaseline: parsed });
      return parsed;
    });
    await refreshMigration();
    return result;
  }

  async function loadMigrationImportPreview(): Promise<SwarmMigrationImportPreview> {
    return withAction('migration:import:preview', async lane => {
      const raw = await lane.request('/api/yuri/swarm/migration/import/preview');
      const parsed = parseSwarmMigrationImportPreview(raw);
      if (lane.current()) emit({ migrationImportPreview: parsed });
      return parsed;
    });
  }

  async function runMigrationImport(input: {
    readonly category: SwarmMigrationImportCategory;
    readonly itemIds?: readonly string[];
  }): Promise<SwarmMigrationImportReport> {
    const operationId = nextOperationId(`mig-${input.category}`);
    try {
      const result = await withAction(`migration:import:${input.category}`, async lane => {
        const raw = await lane.request('/api/yuri/swarm/migration/import', 'POST', {
          category: input.category,
          operationId,
          ...(input.itemIds?.length ? { itemIds: [...input.itemIds] } : {}),
        });
        const parsed = parseSwarmMigrationImportReport(raw);
        if (lane.current()) emit({ lastMigrationImport: parsed });
        if (!parsed.ok) {
          throw new Error(parsed.error || `Migration import ${parsed.status}`);
        }
        return parsed;
      });
      await Promise.allSettled([refreshMigration(), refreshConfig()]);
      return result;
    } catch (error) {
      await refreshMigration();
      throw error;
    }
  }

  async function runMigrationPreflight(service?: SwarmCutoverService): Promise<SwarmMigrationPreflight> {
    const query = service ? `?service=${encodeURIComponent(service)}` : '';
    return withAction(service ? `migration:preflight:${service}` : 'migration:preflight', async lane => {
      const raw = await lane.request(`/api/yuri/swarm/migration/preflight${query}`);
      const parsed = parseSwarmMigrationPreflight(raw);
      if (lane.current()) emit({ migrationPreflight: parsed });
      return parsed;
    });
  }

  async function cutoverMigrationService(
    service: SwarmCutoverService,
    input: {
      readonly ownerConfirmed: boolean;
      readonly expectedGeneration?: number;
      readonly phase?: 'read' | 'write' | 'both';
      readonly entryMode?: SwarmMigrationEntryMode;
    },
  ): Promise<SwarmMigrationCutoverResult> {
    if (input.ownerConfirmed !== true) throw new Error('OWNER_CONFIRMATION_REQUIRED');
    try {
      const result = await withAction(`migration:cutover:${service}`, async lane => {
        const body: Record<string, unknown> = {
          service,
          phase: input.phase ?? 'both',
          ownerConfirmed: true,
        };
        if (typeof input.expectedGeneration === 'number') body.expectedGeneration = input.expectedGeneration;
        if (input.entryMode === 'official' || input.entryMode === 'self_hosted') body.entryMode = input.entryMode;
        const raw = await lane.request('/api/yuri/swarm/migration/cutover', 'POST', body);
        const parsed = parseSwarmMigrationCutoverResult(raw, service);
        if (parsed.preflight && lane.current()) emit({ migrationPreflight: parsed.preflight });
        if (!parsed.ok) {
          throw new Error(parsed.message || parsed.code || 'Cutover rejected');
        }
        return parsed;
      });
      await refreshMigration();
      return result;
    } catch (error) {
      await refreshMigration();
      throw new Error(extractMigrationFailureMessage(error, 'Cutover failed'));
    }
  }

  async function rollbackMigrationService(
    service: SwarmCutoverService,
    input: {
      readonly ownerConfirmed: boolean;
      readonly expectedGeneration?: number;
    },
  ): Promise<SwarmMigrationCutoverResult> {
    if (input.ownerConfirmed !== true) throw new Error('OWNER_CONFIRMATION_REQUIRED');
    try {
      const result = await withAction(`migration:rollback:${service}`, async lane => {
        const body: Record<string, unknown> = {
          service,
          ownerConfirmed: true,
        };
        if (typeof input.expectedGeneration === 'number') body.expectedGeneration = input.expectedGeneration;
        const raw = await lane.request('/api/yuri/swarm/migration/rollback', 'POST', body);
        const parsed = parseSwarmMigrationCutoverResult(raw, service);
        if (!parsed.ok) {
          throw new Error(parsed.message || parsed.code || 'Rollback rejected');
        }
        return parsed;
      });
      await refreshMigration();
      return result;
    } catch (error) {
      await refreshMigration();
      throw new Error(extractMigrationFailureMessage(error, 'Rollback failed'));
    }
  }

  async function retireLegacyNetwork(input: {
    readonly ownerConfirmed: boolean;
    readonly requireManualHostSwitch?: boolean;
  }): Promise<SwarmMigrationRetireResult> {
    if (input.ownerConfirmed !== true) throw new Error('OWNER_CONFIRMATION_REQUIRED');
    try {
      const result = await withAction('migration:retire', async lane => {
        const body: Record<string, unknown> = { ownerConfirmed: true };
        if (typeof input.requireManualHostSwitch === 'boolean') {
          body.requireManualHostSwitch = input.requireManualHostSwitch;
        }
        const raw = await lane.request('/api/yuri/swarm/migration/retire', 'POST', body);
        const parsed = parseSwarmMigrationRetireResult(raw);
        if (!parsed.ok) {
          throw new Error(parsed.message || parsed.code || 'Legacy retirement rejected');
        }
        if (lane.current()) emit({ lastMigrationRetire: parsed });
        return parsed;
      });
      await Promise.allSettled([refreshMigration(), refreshStatus()]);
      return result;
    } catch (error) {
      await refreshMigration();
      throw new Error(extractMigrationFailureMessage(error, 'Legacy retirement failed'));
    }
  }

  return {
    state: () => state,
    refreshAll,
    refreshStatus,
    refreshServices,
    refreshTraffic,
    refreshSync,
    refreshConfig,
    refreshMigration,
    register,
    acknowledgeRecoveryCredentials,
    signIn,
    claimDecision,
    clearPendingJoinRequest,
    recover,
    signOut,
    approveJoinRequest,
    rejectJoinRequest,
    revokeDevice,
    updateDevicePermission,
    updateSyncPolicy,
    triggerSync,
    saveConfig,
    reconcileConfigFile,
    resolveConfigConflict,
    putConfigSecret,
    setSecretDeviceGrant,
    loadImportPreview,
    applyImport,
    runMigrationInventory,
    runMigrationEnroll,
    runMigrationBaseline,
    loadMigrationImportPreview,
    runMigrationImport,
    runMigrationPreflight,
    cutoverMigrationService,
    rollbackMigrationService,
    retireLegacyNetwork,
    replaceLane(next: SwarmControllerDeps | null) {
      if (next) {
        changed = next.changed;
        transport.replaceLane({ request: next.request, current: next.current });
      } else {
        transport.replaceLane(null);
      }
      emit(initialSwarmState());
    },
    dispose() {
      disposed = true;
      transport.replaceLane(null);
    },
  };
}
