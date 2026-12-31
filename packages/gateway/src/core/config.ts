import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Context, Layer } from 'effect';

export type OpenCodeRuntimeMode = 'shared-service' | 'builtin';

export interface RemoteDesktopStartOptions {
  readonly send: (payload: Record<string, unknown> | Uint8Array | ArrayBuffer) => boolean;
  readonly onEnded: (code?: string) => void;
  readonly signal: AbortSignal;
  readonly zoomQuality?: boolean;
}

export interface RemoteDesktopSession {
  readonly handle: (msg: unknown) => void | Promise<void>;
  readonly close: () => void;
}

export interface RemoteDesktopAdapter {
  readonly supported: boolean;
  readonly enabled: boolean;
  readonly platform?: string;
  readonly protocolVersion?: number;
  readonly codecs?: readonly string[];
  readonly virtualDisplay?: boolean;
  readonly start: (options: RemoteDesktopStartOptions) => Promise<RemoteDesktopSession>;
  readonly stop?: () => void;
}

export interface GatewayConfigData {
  readonly port: number;
  readonly host: string;
  readonly dataDir: string;
  readonly settingsPath: string;
  readonly sessionIndexDbPath: string;
  readonly messageQueueDbPath: string;
  readonly transcriptCacheDbPath: string | null;
  readonly contentSearchDbPath: string;
  readonly assistantsDbPath: string;
  readonly autoPolicyStateDir: string;
  readonly scheduledTasksDbPath: string;
  readonly notificationsDbPath: string;
  readonly remoteHostsDbPath: string;
  readonly usageAnalyticsDbPath: string;
  readonly eventLogDbPath: string;
  readonly messageQueueAttachmentRoot: string;
  readonly hostUpdateStateFile: string;
  readonly runtime: 'desktop' | 'web' | 'ssh-remote' | 'test';
  readonly apiOnly: boolean;
  readonly devMode: boolean;
  readonly uiPassword: string | null;
  readonly allowUnauthenticatedLan: boolean;
  readonly opencodeMode: OpenCodeRuntimeMode;
  readonly opencodeBuiltinEnabled: boolean;
  readonly opencodeServiceFile?: string;
  readonly opencodeBinary?: string;
  readonly opencodeUrl?: string;
  readonly opencodePassword?: string;
  readonly opencodePinnedVersion: string;
  readonly opencodeWorkspaceDir: string;
  readonly disableOpenCodeNativeAutomations: boolean;
  readonly nativeLibraryPath?: string;
  readonly onDesktopNotification?: (payload: Record<string, unknown>) => void;
  readonly settingsPersistLock?: <T>(work: () => Promise<T> | T) => Promise<T>;
  readonly remoteHostsAdapter?: {
    listHosts: (source?: 'ssh') => Promise<Array<Record<string, unknown>>> | Array<Record<string, unknown>>;
    prepareHost?: (hostId: string) => Promise<Record<string, unknown>>;
    subscribe?: (listener: () => void) => () => void;
  };
  readonly remoteDesktopAdapter?: RemoteDesktopAdapter;
  readonly hostUpdateAdapter?: {
    host: 'cli' | 'electron' | 'nsh';
    supported: boolean;
    reason?: string | null;
    currentVersion?: (kind?: string) => string;
    verifyRestart?: (operation: Record<string, unknown>) => 'pending' | 'succeeded' | 'failed';
    channel?: () => 'stable' | 'beta' | null;
    inspect?: (channel: 'stable' | 'beta') => Promise<unknown>;
    assertReady?: () => void | Promise<void>;
    execute?: (context: unknown) => Promise<void>;
  };
}

export class GatewayConfig extends Context.Service<GatewayConfig, GatewayConfigData>()(
  '@yuriai/gateway/GatewayConfig',
) {}

export function resolveDefaultDataDir(): string {
  const fromEnv = (process.env.YURI_DATA_DIR || '').trim();
  if (fromEnv) return fromEnv;
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'yuri');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || os.homedir(), 'yuri');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'yuri');
}

function resolveOpenCodeMode(
  overrides: Partial<GatewayConfigData>,
  runtime: GatewayConfigData['runtime'],
): OpenCodeRuntimeMode {
  if (overrides.opencodeMode === 'shared-service' || overrides.opencodeMode === 'builtin') {
    return overrides.opencodeMode;
  }
  if (typeof overrides.opencodeBuiltinEnabled === 'boolean') {
    return overrides.opencodeBuiltinEnabled ? 'builtin' : 'shared-service';
  }
  if (runtime === 'test') {
    return 'builtin';
  }
  const explicitMode = (process.env.YURI_OPENCODE_MODE || '').trim().toLowerCase();
  if (explicitMode === 'builtin') return 'builtin';
  if (explicitMode === 'shared-service' || explicitMode === 'shared') return 'shared-service';
  const sharedEnv = (process.env.YURI_OPENCODE_SHARED_SERVICE || '').trim().toLowerCase();
  if (sharedEnv === '0' || sharedEnv === 'false' || sharedEnv === 'off') return 'builtin';
  return 'shared-service';
}

function resolveAutoPolicyStateDir(options: {
  dataDir: string;
  opencodeMode: OpenCodeRuntimeMode;
  opencodeServiceFile?: string;
  opencodeUrl?: string;
  isolatedForTest: boolean;
}): string {
  if (options.opencodeMode === 'builtin' || options.isolatedForTest) {
    return path.join(options.dataDir, 'auto-policies');
  }
  const scopeKey = options.opencodeUrl
    ? `url:${options.opencodeUrl.replace(/\/+$/, '')}`
    : options.opencodeServiceFile
      ? `service-file:${path.resolve(options.opencodeServiceFile)}`
      : 'default-shared-service';
  const scopeHash = crypto.createHash('sha256').update(scopeKey).digest('hex').slice(0, 16);
  const stateRoot = path.join(
    process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'),
    'yuri',
    'auto-policies',
  );
  return path.join(stateRoot, scopeHash);
}

export function buildGatewayConfig(overrides: Partial<GatewayConfigData> = {}): GatewayConfigData {
  const dataDir = overrides.dataDir ?? resolveDefaultDataDir();
  const runtime =
    overrides.runtime ??
    ((process.env.YURI_RUNTIME as GatewayConfigData['runtime']) || 'desktop');
  const runtimeEnv = process.env;
  const nodeEnvKey = 'NODE_ENV';
  const devMode =
    overrides.devMode ??
    (runtimeEnv[nodeEnvKey] === 'development' ||
      runtimeEnv.YURI_DEV === '1' ||
      runtimeEnv.YURI_DEV === 'true');
  const opencodeMode = resolveOpenCodeMode(overrides, runtime);
  const opencodeServiceFile =
    overrides.opencodeServiceFile ?? (process.env.YURI_OPENCODE_SERVICE_FILE?.trim() || undefined);
  const opencodeUrl =
    overrides.opencodeUrl ??
    (process.env.YURI_OPENCODE_URL?.trim() || process.env.OPENCODE_SERVER_URL?.trim() || undefined);

  const isTestRuntime =
    runtime === 'test' ||
    runtimeEnv.VITEST === 'true' ||
    runtimeEnv[nodeEnvKey] === 'test';

  return {
    port: overrides.port ?? Number(process.env.YURI_PORT || 3456),
    host: overrides.host ?? (process.env.YURI_HOST || '127.0.0.1'),
    dataDir,
    settingsPath: overrides.settingsPath ?? path.join(dataDir, 'settings.json'),
    sessionIndexDbPath: overrides.sessionIndexDbPath ?? path.join(dataDir, 'session-index.sqlite'),
    messageQueueDbPath: overrides.messageQueueDbPath ?? path.join(dataDir, 'message-queue.sqlite'),
    transcriptCacheDbPath:
      overrides.transcriptCacheDbPath !== undefined
        ? overrides.transcriptCacheDbPath
        : (process.env.YURI_TRANSCRIPT_CACHE_DB_PATH?.trim() || null),
    contentSearchDbPath: overrides.contentSearchDbPath ?? path.join(dataDir, 'content-search.sqlite'),
    assistantsDbPath: overrides.assistantsDbPath ?? path.join(dataDir, 'assistants.sqlite'),
    // Gateways sharing one OpenCode service coordinate single-owner auto-policies and pauses here.
    autoPolicyStateDir:
      overrides.autoPolicyStateDir ??
      resolveAutoPolicyStateDir({
        dataDir,
        opencodeMode,
        opencodeServiceFile,
        opencodeUrl,
        isolatedForTest: runtime === 'test' || (overrides.opencodeMode === undefined && isTestRuntime),
      }),
    scheduledTasksDbPath: overrides.scheduledTasksDbPath ?? path.join(dataDir, 'scheduled-tasks.sqlite'),
    notificationsDbPath: overrides.notificationsDbPath ?? path.join(dataDir, 'session-unread.sqlite'),
    remoteHostsDbPath: overrides.remoteHostsDbPath ?? path.join(dataDir, 'remote-hosts.sqlite'),
    usageAnalyticsDbPath: overrides.usageAnalyticsDbPath ?? path.join(dataDir, 'usage-analytics-cache.sqlite'),
    eventLogDbPath: overrides.eventLogDbPath ?? path.join(dataDir, 'gateway-events.sqlite'),
    messageQueueAttachmentRoot:
      overrides.messageQueueAttachmentRoot ?? path.join(dataDir, 'message-queue-attachments'),
    hostUpdateStateFile: overrides.hostUpdateStateFile ?? path.join(dataDir, 'host-update-state.json'),
    runtime,
    apiOnly: overrides.apiOnly ?? process.env.YURI_API_ONLY === 'true',
    devMode,
    uiPassword:
      overrides.uiPassword !== undefined
        ? overrides.uiPassword
        : (process.env.YURI_UI_PASSWORD?.trim() || null),
    allowUnauthenticatedLan:
      overrides.allowUnauthenticatedLan ?? process.env.YURI_ALLOW_UNAUTHENTICATED_LAN === 'true',
    opencodeMode,
    opencodeBuiltinEnabled: opencodeMode === 'builtin',
    opencodeServiceFile,
    opencodeBinary:
      overrides.opencodeBinary ??
      (process.env.OPENCODE_BINARY?.trim() || process.env.YURI_OPENCODE_BINARY?.trim() || undefined),
    opencodeUrl,
    opencodePassword:
      overrides.opencodePassword ??
      (process.env.YURI_OPENCODE_PASSWORD?.trim() || process.env.OPENCODE_SERVER_PASSWORD?.trim() || undefined),
    opencodePinnedVersion: overrides.opencodePinnedVersion ?? '2.2.1',
    opencodeWorkspaceDir:
      overrides.opencodeWorkspaceDir ?? (process.env.YURI_OPENCODE_CWD || os.homedir()),
    disableOpenCodeNativeAutomations: overrides.disableOpenCodeNativeAutomations ?? true,
    nativeLibraryPath: overrides.nativeLibraryPath,
    onDesktopNotification: overrides.onDesktopNotification,
    settingsPersistLock: overrides.settingsPersistLock,
    remoteHostsAdapter: overrides.remoteHostsAdapter,
    remoteDesktopAdapter: overrides.remoteDesktopAdapter,
    hostUpdateAdapter: overrides.hostUpdateAdapter,
  };
}

export const GatewayConfigLive = (overrides: Partial<GatewayConfigData> = {}) =>
  Layer.succeed(GatewayConfig, buildGatewayConfig(overrides));
