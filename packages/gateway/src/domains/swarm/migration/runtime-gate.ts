import { Effect } from 'effect';
import fs from 'node:fs';
import path from 'node:path';
import type { GatewayMiddleware, RouteContext } from '../../../core/router.ts';
import type { PublicClient } from '../../auth/client-auth.ts';
import type { SettingsStore } from '../../config/settings-store.ts';
import {
  ALL_CUTOVER_SERVICES,
  type MigrationEntryMode,
  type ServiceCutoverState,
  type SwarmCutoverService,
} from './types.ts';

const RELAY_HEADER = 'x-yuri-relay-connection';
const GATE_FILENAME = 'swarm-migration-gate.json';
const NO_STORE_HEADERS = { 'cache-control': 'private, no-store' };

const RESERVED_HOST_SEGMENTS = new Set(['self', 'capabilities', 'fleet', 'status-stream', 'projects']);

export interface RuntimeServiceGateState {
  readonly managed: boolean;
  readonly readPath: 'legacy' | 'swarm';
  readonly writePath: 'legacy' | 'frozen' | 'swarm';
  readonly confirmedGeneration: number;
  readonly entryMode: MigrationEntryMode;
  readonly updatedAt: number;
}

export interface MigrationRuntimeGateSnapshot {
  readonly version: 1;
  readonly services: Readonly<Record<SwarmCutoverService, RuntimeServiceGateState>>;
  readonly manualHostSwitchDisabled: boolean;
  readonly legacyNetworkRetired: boolean;
  readonly updatedAt: number;
}

export interface SwarmServiceGateDecision {
  readonly allowed: boolean;
  readonly status?: number;
  readonly code?: string;
  readonly message?: string;
}

export interface SwarmServiceGate {
  evaluateSwarmRequest(input: {
    readonly service: string;
    readonly method: string;
    readonly pathname?: string;
  }): SwarmServiceGateDecision;
  isReplicaScopeAllowed(scope: string): boolean;
  onServiceDisabled(listener: (service: SwarmCutoverService, permissionKeys: readonly string[]) => void): () => void;
}

export interface MigrationRuntimeGate extends SwarmServiceGate {
  snapshot(): MigrationRuntimeGateSnapshot;
  getServiceState(service: SwarmCutoverService): RuntimeServiceGateState;
  isManualHostSwitchDisabled(): boolean;
  isLegacyNetworkRetired(): boolean;
  setReadPath(service: SwarmCutoverService, target: 'legacy' | 'swarm', entryMode?: MigrationEntryMode): void;
  setWritePath(
    service: SwarmCutoverService,
    writePath: 'legacy' | 'frozen' | 'swarm',
    confirmedGeneration?: number,
    entryMode?: MigrationEntryMode,
  ): void;
  setManualHostSwitchDisabled(disabled: boolean): void;
  setLegacyNetworkRetired(retired: boolean): void;
  reconcileFromStore(input: {
    readonly cutoverStates: readonly ServiceCutoverState[];
    readonly manualHostSwitchDisabled?: boolean;
    readonly legacyNetworkRetired?: boolean;
  }): void;
  syncSettings(): Promise<void>;
}

export interface CreateMigrationRuntimeGateOptions {
  readonly dataDir: string;
  readonly gateFilePath?: string;
  readonly getSettings?: () => SettingsStore | undefined;
  readonly now?: () => number;
}

export const SWARM_PERMISSION_KEYS_BY_CUTOVER_SERVICE: Readonly<Record<SwarmCutoverService, readonly string[]>> = {
  catalog: ['catalog'],
  session: ['session', 'workspace'],
  config: ['config', 'config-secret-grant', 'plugin', 'knowledge'],
  provider: ['provider'],
  automation: ['worker', 'automation'],
  usage: ['usage'],
  desktop: ['desktop', 'clipboard'],
};

const CUTOVER_SERVICE_BY_PERMISSION_KEY: Readonly<Record<string, SwarmCutoverService>> = {
  catalog: 'catalog',
  session: 'session',
  workspace: 'session',
  config: 'config',
  'config-secret-grant': 'config',
  plugin: 'config',
  knowledge: 'config',
  provider: 'provider',
  worker: 'automation',
  automation: 'automation',
  usage: 'usage',
  desktop: 'desktop',
  clipboard: 'desktop',
};

function isReadMethod(method: string): boolean {
  const upper = method.toUpperCase();
  return upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS';
}

function defaultServiceState(): RuntimeServiceGateState {
  return {
    managed: false,
    readPath: 'legacy',
    writePath: 'legacy',
    confirmedGeneration: 0,
    entryMode: 'unknown',
    updatedAt: 0,
  };
}

function createDefaultState(): {
  services: Record<SwarmCutoverService, RuntimeServiceGateState>;
  manualHostSwitchDisabled: boolean;
  legacyNetworkRetired: boolean;
  updatedAt: number;
} {
  const services = {} as Record<SwarmCutoverService, RuntimeServiceGateState>;
  for (const svc of ALL_CUTOVER_SERVICES) {
    services[svc] = defaultServiceState();
  }
  return {
    services,
    manualHostSwitchDisabled: false,
    legacyNetworkRetired: false,
    updatedAt: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function parseEntryMode(value: unknown): MigrationEntryMode {
  return value === 'official' || value === 'self_hosted' ? value : 'unknown';
}

function readPersistedGate(filePath: string) {
  const base = createDefaultState();
  try {
    if (!fs.existsSync(filePath)) return base;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return base;
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return base;
    if (isRecord(parsed.services)) {
      for (const svc of ALL_CUTOVER_SERVICES) {
        const entry = parsed.services[svc];
        if (!isRecord(entry)) continue;
        const readPath = entry.readPath === 'swarm' ? 'swarm' : 'legacy';
        const writePath =
          entry.writePath === 'swarm' ? 'swarm' : entry.writePath === 'frozen' ? 'frozen' : 'legacy';
        const confirmedGeneration =
          typeof entry.confirmedGeneration === 'number' && Number.isFinite(entry.confirmedGeneration)
            ? Math.max(0, Math.floor(entry.confirmedGeneration))
            : 0;
        const updatedAt =
          typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
        const managed =
          entry.managed === true ||
          readPath !== 'legacy' ||
          writePath !== 'legacy' ||
          confirmedGeneration > 0;
        base.services[svc] = {
          managed,
          readPath,
          writePath,
          confirmedGeneration,
          entryMode: parseEntryMode(entry.entryMode),
          updatedAt,
        };
      }
    }
    base.manualHostSwitchDisabled = parsed.manualHostSwitchDisabled === true;
    base.legacyNetworkRetired = parsed.legacyNetworkRetired === true;
    base.updatedAt =
      typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0;
  } catch {
    return createDefaultState();
  }
  return base;
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

export function createMigrationRuntimeGate(options: CreateMigrationRuntimeGateOptions): MigrationRuntimeGate {
  const filePath = options.gateFilePath ?? path.join(options.dataDir, GATE_FILENAME);
  const now = options.now ?? (() => Date.now());
  const state = readPersistedGate(filePath);
  const disableListeners = new Set<(service: SwarmCutoverService, permissionKeys: readonly string[]) => void>();
  let pendingSettingsSync: Promise<void> = Promise.resolve();

  const snapshot = (): MigrationRuntimeGateSnapshot => {
    const services = {} as Record<SwarmCutoverService, RuntimeServiceGateState>;
    for (const svc of ALL_CUTOVER_SERVICES) {
      services[svc] = { ...state.services[svc] };
    }
    return {
      version: 1,
      services,
      manualHostSwitchDisabled: state.manualHostSwitchDisabled,
      legacyNetworkRetired: state.legacyNetworkRetired,
      updatedAt: state.updatedAt,
    };
  };

  const scheduleSettingsProjection = () => {
    const settings = options.getSettings?.();
    if (!settings) return;
    const snap = snapshot();
    pendingSettingsSync = pendingSettingsSync
      .then(() =>
        settings.persist((current) => {
          const prevCutover = isRecord(current.swarmCutover) ? current.swarmCutover : {};
          return {
            swarmCutover: {
              ...prevCutover,
              version: snap.version,
              services: snap.services,
              manualHostSwitchDisabled: snap.manualHostSwitchDisabled,
              legacyNetworkRetired: snap.legacyNetworkRetired,
              updatedAt: snap.updatedAt,
            },
            swarmLegacyManualHostSwitchDisabled: snap.manualHostSwitchDisabled,
          };
        }),
      )
      .then(() => undefined)
      .catch(() => undefined);
  };

  const persistNow = () => {
    const snap = snapshot();
    atomicWriteJson(filePath, snap);
    scheduleSettingsProjection();
  };

  const notifyDisabled = (service: SwarmCutoverService) => {
    const keys = SWARM_PERMISSION_KEYS_BY_CUTOVER_SERVICE[service] ?? [service];
    for (const listener of disableListeners) {
      try {
        listener(service, keys);
      } catch {
        // listener errors must not corrupt gate state
      }
    }
  };

  return {
    snapshot,
    getServiceState(service) {
      return { ...state.services[service] };
    },
    isManualHostSwitchDisabled() {
      return state.manualHostSwitchDisabled;
    },
    isLegacyNetworkRetired() {
      return state.legacyNetworkRetired;
    },
    setReadPath(service, target, entryMode) {
      const prev = state.services[service];
      const ts = now();
      state.services[service] = {
        ...prev,
        managed: true,
        readPath: target,
        ...(entryMode && entryMode !== 'unknown' ? { entryMode } : {}),
        updatedAt: ts,
      };
      state.updatedAt = ts;
      persistNow();
      if (prev.readPath === 'swarm' && target === 'legacy') {
        notifyDisabled(service);
      }
    },
    setWritePath(service, writePath, confirmedGeneration, entryMode) {
      const prev = state.services[service];
      const ts = now();
      state.services[service] = {
        ...prev,
        managed: true,
        writePath,
        confirmedGeneration:
          confirmedGeneration !== undefined ? Math.max(prev.confirmedGeneration, confirmedGeneration) : prev.confirmedGeneration,
        ...(entryMode && entryMode !== 'unknown' ? { entryMode } : {}),
        updatedAt: ts,
      };
      state.updatedAt = ts;
      persistNow();
      if (prev.writePath === 'swarm' && writePath !== 'swarm') {
        notifyDisabled(service);
      }
    },
    setManualHostSwitchDisabled(disabled) {
      const ts = now();
      state.manualHostSwitchDisabled = disabled;
      state.updatedAt = ts;
      persistNow();
    },
    setLegacyNetworkRetired(retired) {
      const ts = now();
      state.legacyNetworkRetired = retired;
      state.updatedAt = ts;
      persistNow();
    },
    reconcileFromStore(input) {
      let changed = false;
      for (const row of input.cutoverStates) {
        const cur = state.services[row.service];
        if (!cur) continue;
        const rowManaged =
          row.readPath !== 'legacy' ||
          row.writePath !== 'legacy' ||
          row.confirmedGeneration > 0 ||
          row.updatedAt > 0;
        if (!rowManaged) continue;
        if (row.updatedAt > cur.updatedAt || (!cur.managed && rowManaged)) {
          state.services[row.service] = {
            managed: true,
            readPath: row.readPath,
            writePath: row.writePath,
            confirmedGeneration: Math.max(cur.confirmedGeneration, row.confirmedGeneration),
            entryMode: row.entryMode !== 'unknown' ? row.entryMode : cur.entryMode,
            updatedAt: Math.max(cur.updatedAt, row.updatedAt),
          };
          changed = true;
        }
      }
      if (input.manualHostSwitchDisabled === true && !state.manualHostSwitchDisabled) {
        state.manualHostSwitchDisabled = true;
        changed = true;
      }
      if (input.legacyNetworkRetired === true && !state.legacyNetworkRetired) {
        state.legacyNetworkRetired = true;
        changed = true;
      }
      if (changed) {
        state.updatedAt = Math.max(state.updatedAt, now());
        persistNow();
      }
    },
    syncSettings() {
      scheduleSettingsProjection();
      return pendingSettingsSync;
    },
    evaluateSwarmRequest(input) {
      const cutoverService = CUTOVER_SERVICE_BY_PERMISSION_KEY[input.service];
      if (!cutoverService) return { allowed: true };
      const svcState = state.services[cutoverService];
      if (!svcState || !svcState.managed) return { allowed: true };

      if (isReadMethod(input.method)) {
        if (svcState.readPath !== 'swarm') {
          return {
            allowed: false,
            status: 409,
            code: 'swarm_read_not_active',
            message: `Swarm cross-device read ingress for '${cutoverService}' is inactive (readPath=${svcState.readPath})`,
          };
        }
        return { allowed: true };
      }

      if (svcState.writePath !== 'swarm') {
        return {
          allowed: false,
          status: 409,
          code: 'swarm_write_not_active',
          message: `Swarm cross-device write ingress for '${cutoverService}' is inactive (writePath=${svcState.writePath})`,
        };
      }
      return { allowed: true };
    },
    isReplicaScopeAllowed(scope) {
      let cutoverService: SwarmCutoverService | null = null;
      if (scope === 'usage') cutoverService = 'usage';
      else if (scope.startsWith('catalog:')) cutoverService = 'catalog';
      else if (scope.startsWith('config:') || scope.startsWith('swarm.knowledge.')) cutoverService = 'config';
      else if (scope.startsWith('swarm.automation.schedule.')) cutoverService = 'automation';
      if (!cutoverService) return true;
      const svcState = state.services[cutoverService];
      if (!svcState || !svcState.managed) return true;
      return svcState.readPath === 'swarm' || svcState.writePath === 'swarm';
    },
    onServiceDisabled(listener) {
      disableListeners.add(listener);
      return () => {
        disableListeners.delete(listener);
      };
    },
  };
}

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * Classifies legacy HTTP routes to their owning Swarm cutover service.
 * Account (/auth/*, /api/passkeys*, /api/auth/*), independent Push (/api/push/*, /api/notifications/*),
 * Swarm (/api/yuri/swarm/*), and health/status paths always return null so they are never blocked here.
 */
export function classifyLegacyRequestPath(rawPathname: string): SwarmCutoverService | null {
  const pathname = rawPathname.toLowerCase();

  // Always preserve health, account, push, and swarm endpoints
  if (
    pathname === '/health' ||
    pathname === '/api/version' ||
    pathname === '/api/yuri/relay/status' ||
    matchesPrefix(pathname, '/auth') ||
    matchesPrefix(pathname, '/api/auth') ||
    matchesPrefix(pathname, '/api/passkeys') ||
    matchesPrefix(pathname, '/api/push') ||
    matchesPrefix(pathname, '/api/notifications') ||
    matchesPrefix(pathname, '/api/yuri/swarm')
  ) {
    return null;
  }

  // Provider routes MUST be checked before generic /api/config/*
  if (
    matchesPrefix(pathname, '/api/config/catalog/providers') ||
    matchesPrefix(pathname, '/api/config/providers') ||
    matchesPrefix(pathname, '/api/provider') ||
    matchesPrefix(pathname, '/api/yuri/llm') ||
    matchesPrefix(pathname, '/api/small-model') ||
    matchesPrefix(pathname, '/api/zen/models') ||
    matchesPrefix(pathname, '/api/quota')
  ) {
    return 'provider';
  }

  if (
    matchesPrefix(pathname, '/api/projects') ||
    matchesPrefix(pathname, '/api/yuri/workspaces') ||
    matchesPrefix(pathname, '/api/yuri/session-index') ||
    matchesPrefix(pathname, '/api/session-folders') ||
    matchesPrefix(pathname, '/api/yuri/session-unread') ||
    matchesPrefix(pathname, '/api/yuri/content-search')
  ) {
    return 'catalog';
  }

  if (
    matchesPrefix(pathname, '/api/session') ||
    matchesPrefix(pathname, '/api/sessions') ||
    pathname === '/api/session-activity' ||
    matchesPrefix(pathname, '/api/yuri/sessions') ||
    matchesPrefix(pathname, '/api/yuri/conversations') ||
    matchesPrefix(pathname, '/api/yuri/message-queue') ||
    matchesPrefix(pathname, '/api/yuri/next-prompt')
  ) {
    return 'session';
  }

  if (
    matchesPrefix(pathname, '/api/config') ||
    matchesPrefix(pathname, '/api/behavior/agents-md') ||
    matchesPrefix(pathname, '/api/magic-prompts') ||
    matchesPrefix(pathname, '/api/plugin') ||
    matchesPrefix(pathname, '/api/config-sync')
  ) {
    return 'config';
  }

  if (
    matchesPrefix(pathname, '/api/yuri/assistants') ||
    matchesPrefix(pathname, '/api/yuri/scheduled-tasks') ||
    matchesPrefix(pathname, '/api/yuri/scheduled-task-runs') ||
    matchesPrefix(pathname, '/api/permission-auto-accept') ||
    matchesPrefix(pathname, '/api/question-auto-delegate') ||
    matchesPrefix(pathname, '/api/yuri/scripts')
  ) {
    return 'automation';
  }

  if (matchesPrefix(pathname, '/api/usage')) {
    return 'usage';
  }

  if (matchesPrefix(pathname, '/api/remote-desktop')) {
    return 'desktop';
  }

  return null;
}

export interface LegacyMigrationGuardDeps {
  readonly auth?: {
    readonly clients: {
      readonly get: (clientId: string) => Promise<PublicClient | null>;
    };
  };
  readonly getRemoteHosts?: () =>
    | {
        readonly list: () => Promise<{
          readonly hosts?: ReadonlyArray<{ readonly id: string; readonly source?: string }>;
        }>;
      }
    | undefined;
}

async function isLegacyPairedOrRelayRequest(ctx: RouteContext, deps: LegacyMigrationGuardDeps): Promise<boolean> {
  if (ctx.headers.has(RELAY_HEADER)) return true;
  const auth = ctx.auth;
  if (!auth?.authenticated) return false;
  if (auth.usesRelay === true || auth.method === 'pairing') return true;
  if (auth.method === 'url-token' && auth.clientId && deps.auth) {
    const client = await deps.auth.clients.get(auth.clientId).catch(() => null);
    if (client && (client.usesRelay === true || client.authMethod === 'pairing')) return true;
  }
  return false;
}

function extractRemoteHostTargetId(pathname: string): string | null {
  const match = /^\/api\/hosts\/([^/]+)(?:\/|$)/.exec(pathname);
  if (!match?.[1]) return null;
  let hostId: string;
  try {
    hostId = decodeURIComponent(match[1]);
  } catch {
    hostId = match[1];
  }
  if (!hostId || RESERVED_HOST_SEGMENTS.has(hostId.toLowerCase())) return null;
  return hostId;
}

/**
 * Post-auth middleware that enforces per-service legacy paired/Relay cutover & freeze,
 * manual Host switch deactivation (preserving local & SSH hosts), and retired pairing/relay blocking.
 * Local owner sessions, managed SSH desktop connections, account routes, and independent Push are always preserved.
 */
export function createLegacyMigrationGuardMiddleware(
  gate: MigrationRuntimeGate,
  deps: LegacyMigrationGuardDeps = {},
): GatewayMiddleware {
  return (ctx, next) => {
    const method = ctx.request.method.toUpperCase();
    if (method === 'OPTIONS') return next(ctx);

    const pathname = ctx.url.pathname;
    const lowerPath = pathname.toLowerCase();

    // 1) Block creating/redeeming legacy pairings or re-enabling legacy Private Relay once retired
    if (gate.isLegacyNetworkRetired()) {
      if (
        (method === 'POST' && lowerPath === '/api/client-auth/pairing/sessions') ||
        (method === 'POST' && lowerPath === '/api/client-auth/pairing/redeem') ||
        (method === 'POST' && lowerPath === '/api/yuri/relay/enable') ||
        (method === 'POST' && lowerPath === '/api/yuri/relay/endpoints')
      ) {
        return Effect.succeed(
          Response.json(
            {
              code: 'legacy_network_retired',
              error: 'Legacy pairing and Private Relay have been retired after Swarm migration',
            },
            { status: 410, headers: NO_STORE_HEADERS },
          ),
        );
      }
    }

    // 2) Manual Host Switch disabled: block legacy paired/manual relay & direct host endpoints,
    //    while preserving local routes AND SSH remote hosts!
    const targetHostId = gate.isManualHostSwitchDisabled() ? extractRemoteHostTargetId(pathname) : null;
    if (targetHostId) {
      return Effect.promise(async () => {
        const remoteHosts = deps.getRemoteHosts?.();
        const listed = remoteHosts ? await remoteHosts.list().catch(() => null) : null;
        const matched = listed?.hosts?.find((h) => h.id === targetHostId);
        const source = matched?.source;
        // Preserve SSH and local hosts unconditionally
        if (source === 'ssh' || source === 'local') {
          return null;
        }
        // Block legacy relay / direct manual hosts (or any host access coming from a legacy paired/relay client)
        if (source === 'relay' || source === 'direct' || (await isLegacyPairedOrRelayRequest(ctx, deps))) {
          return Response.json(
            {
              code: 'manual_host_switch_disabled',
              error: 'Legacy manual Host switching has been disabled; use Swarm or managed SSH',
              hostId: targetHostId,
              ...(source ? { source } : {}),
            },
            { status: 410, headers: NO_STORE_HEADERS },
          );
        }
        return null;
      }).pipe(Effect.flatMap((blocked) => (blocked ? Effect.succeed(blocked) : next(ctx))));
    }

    // 3) Per-service freeze & cutover blocking — strictly scoped to legacy paired/Relay ingress!
    const service = classifyLegacyRequestPath(pathname);
    if (!service) return next(ctx);

    const svcState = gate.getServiceState(service);
    if (!svcState.managed) return next(ctx);

    const reading = isReadMethod(method);
    const shouldBlock = reading
      ? svcState.readPath === 'swarm'
      : svcState.writePath === 'frozen' || svcState.writePath === 'swarm';
    if (!shouldBlock) return next(ctx);

    // Fast synchronous check for non-legacy local/cookie/bearer without relay header
    const hasRelayHeader = ctx.headers.has(RELAY_HEADER);
    const auth = ctx.auth;
    if (!hasRelayHeader && auth?.authenticated && auth.usesRelay !== true && auth.method !== 'pairing' && auth.method !== 'url-token') {
      return next(ctx);
    }

    return Effect.promise(() => isLegacyPairedOrRelayRequest(ctx, deps)).pipe(
      Effect.flatMap((isLegacy) => {
        if (!isLegacy) return next(ctx);
        if (!reading && svcState.writePath === 'frozen') {
          return Effect.succeed(
            Response.json(
              {
                code: 'legacy_ingress_frozen',
                error: `Legacy write ingress for '${service}' is frozen during Swarm cutover`,
                service,
                phase: 'write',
                writePath: 'frozen',
                confirmedGeneration: svcState.confirmedGeneration,
              },
              { status: 409, headers: NO_STORE_HEADERS },
            ),
          );
        }
        return Effect.succeed(
          Response.json(
            {
              code: 'service_migrated_to_swarm',
              error: `Service '${service}' has migrated to Swarm; reconnect via Swarm instead of legacy pairing/Relay`,
              service,
              phase: reading ? 'read' : 'write',
              readPath: svcState.readPath,
              writePath: svcState.writePath,
              confirmedGeneration: svcState.confirmedGeneration,
            },
            { status: 410, headers: NO_STORE_HEADERS },
          ),
        );
      }),
    );
  };
}
