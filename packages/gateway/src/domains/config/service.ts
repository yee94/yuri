import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { GatewayConfigData } from '../../core/config.ts';
import type { GatewayRouter, RouteContext } from '../../core/router.ts';
import { customProviderProtocols, resolveCustomProviderURL } from '../../../../web/shared/custom-provider-protocol.js';
import { expandPath } from '../workspace/fs-service.ts';
import { body, fail, isRecord, json, required, requestDirectory, route, text, type Body } from '../workspace/http.ts';
import * as entities from './entities.ts';
import { localProjects, writeFileAtomic, type Settings, type SettingsStore } from './settings-store.ts';
import type { SwarmConfigFeature } from '../swarm/config/types.ts';
import type { RuntimeModels } from '../swarm/runtime-models.ts';
import { yuriConfigFilePath, type ConfigLocations } from '../../plugins/config-files.ts';
import { ensureLocalOpenCodeMigration, ensureSwarmOpenCodeMigration } from '../../plugins/opencode-migration.ts';
import type { YuriPluginHostService } from '../../plugins/plugin-host.ts';
import {
  assertPatchOk,
  buildSwarmCustomProviderConfig,
  buildSwarmSkillDetail,
  extractSharedPreferences,
  listPrivateSkillFiles,
  locateSwarmEntity,
  maskSwarmMcpEntry,
  mergeEntityFieldsForSwarm,
  nextSwarmOpId,
  overlaySharedPreferences,
  resolveSwarmProjectId,
  safePrivateSkillFile,
  sanitizeMcpForSwarm,
  swarmPrivateTuiPath,
  swarmSkillPrivateDir,
  writeSwarmSkillSupportingFiles,
} from './swarm-bridge.ts';

export { customProviderProtocols, resolveCustomProviderURL };

/** Portless access to the active OpenCode runtime. Absent until the runtime domain is wired. */
export type RuntimeRequestFn = (path: string, init?: RequestInit) => Promise<Response>;

export interface ConfigServiceDeps {
  readonly hubId?: string;
  readonly config: GatewayConfigData;
  readonly settings: SettingsStore;
  readonly swarmConfig?: SwarmConfigFeature | null;
  readonly pluginHost?: YuriPluginHostService | null;
  readonly yuriConfigDir?: string;
  readonly runtimeRequest?: RuntimeRequestFn;
  readonly fetchImpl?: typeof fetch;
  readonly opencodeConfigDir?: string;
  readonly homeDir?: string;
  readonly version?: string;
  readonly onShutdown?: () => void | Promise<void>;
  readonly onRetryOpenCode?: () => Promise<boolean>;
  readonly onSettingsUpdated?: (changes: Settings) => void | Promise<void>;
}

/**
 * Settings a client may write through `/api/config/settings`, mirroring the legacy server's sanitizer.
 * Everything else (relay and auth secrets, `publicOrigin`, remote hosts, unknown keys) is host-owned.
 */
const WRITABLE_SETTINGS: ReadonlySet<string> = new Set(`
  activeProjectId activityRenderMode autoCreateWorktree autoDeleteAfterDays autoDeleteEnabled chatRenderMode
  collapsedModelProviders collapsibleThinkingBlocks cornerRadius darkThemeId defaultAgent defaultFileViewerPreview
  defaultGitIdentityId defaultModel defaultVariant desktopKeepAwakeEnabled desktopLanAccessEnabled
  desktopMinimizeToTrayEnabled desktopWindowControlsPosition dictationEnabled diffLayoutPreference directoryShowHidden
  draftStarters favoriteModels filesViewShowGitignored followUpBehavior fontSize gitChangesViewMode gitModelId
  gitProviderId githubClientId githubScopes gitmojiEnabled globalBehaviorPrompt hiddenModels homeDirectory
  hubProjectLayout inputBarOffset inputSpellcheckEnabled lastDirectory lightThemeId magpieHiddenProviders magpieUsageUrl
  markdownDisplayMode maxLastMessageLength messageLimit messageStreamTransport mobileKeyboardMode monoFont
  nativeNotificationsEnabled notificationMode notificationTemplates notifyOnAssistants notifyOnCompletion notifyOnError
  notifyOnGoals notifyOnPermission notifyOnQuestion notifyOnScheduledTasks notifyOnSubtasks openCodeUpdateToastDismissedVersion
  openInAppId opencodeBinary padding permissionAutoAccept pinnedDirectories projectSortOrder promptNavigatorEnabled
  providerOrder pwaAppName pwaOrientation questionAutoDelegateEnabled recentAgents recentEfforts recentModels recentSearches reportUsage
  responseStyleCustomInstructions responseStyleEnabled responseStylePreset securityScopedBookmarks sessionGoalEnabled
  sessionRetentionAction sessionTitleRefreshEnabled shortcutOverrides showAssistantTps showDeletionDialog
  showExpandedBashTools showOpenCodeUpdateNotifications showReasoningTraces showSplitAssistantMessageActions
  showSubagentTaskDetails showTextJustificationActivity showToolFileIcons showTurnChangedFiles sidebarBrandName sidebarView
  skillCatalogs smallModelOverride smallModelUseDefault splashBgDark splashBgLight splashFgDark splashFgLight stickyUserHeader
  sttLanguage sttLocalModel sttModel sttProvider sttServerUrl summarizeLastMessage summaryCommitPrompt summaryCustomAPIToken
  summaryCustomBaseURL summaryCustomModelID summaryLength summaryModelID summaryModelMode summaryProviderID
  summarySessionTitlePrompt summaryThreshold terminalFontSize themeId themeVariant timeFormatPreference toolCallExpansion
  typographySizes uiFont uiLanguage usageAutoRefresh usageCollapsedFamilies usageDisplayMode usageDropdownProviders
  usageExpandedFamilies usageModelGroups usageProviderOrder usageRefreshIntervalMs usageSelectedModels usageShowPredValues usageLowQuotaPercent
  useSystemTheme userMessageRenderingMode weekStartPreference zenModel
`.trim().split(/\s+/));

/** Write-only secrets: reads expose a `has<Name>` flag instead of the value. */
const SECRET_SETTINGS = ['summaryCustomAPIToken', 'openaiApiKey', 'openaiCompatibleApiKey', 'sttApiKey'];

const PROJECT_FIELDS = [
  'id', 'path', 'paths', 'hostId', 'label', 'icon', 'iconImage', 'iconBackground', 'color', 'defaultModel', 'addedAt',
  'lastOpenedAt', 'sidebarCollapsed',
];

const pick = (source: Settings, keys: Iterable<string>): Settings =>
  Object.fromEntries([...keys].filter((key) => Object.hasOwn(source, key)).map((key) => [key, source[key]]));

function sanitizeProjectsUpdate(value: unknown): Settings[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const sanitized: Settings[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    const projectPath = typeof entry.path === 'string' ? entry.path.trim() : '';
    if (!id || !projectPath || seen.has(id)) continue;
    seen.add(id);
    const cleaned = pick(entry, PROJECT_FIELDS);
    cleaned.id = id;
    cleaned.path = projectPath;
    if (Array.isArray(entry.paths)) {
      const paths = entry.paths
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim());
      if (paths.length > 0) cleaned.paths = paths;
      else delete cleaned.paths;
    }
    sanitized.push(cleaned);
  }
  return sanitized;
}

// Old layouts have no activity baseline. Preserve their order through the first refresh.
const projectOrderStart = Date.now();

function projectActivity(settings: Settings) {
  const saved = settings.projectOrderActivity;
  return isRecord(saved) && typeof saved.since === 'number' && isRecord(saved.byId)
    ? { since: saved.since, byId: saved.byId, serverManaged: true }
    : { since: projectOrderStart, byId: {} as Settings, serverManaged: true };
}

/** Response projection: an explicit allowlist, plus sanitized `projects` and secret presence flags. */
export function formatSettingsResponse(settings: Settings): Settings {
  const result = pick(settings, WRITABLE_SETTINGS);
  if (settings.projectOrderActivity) result.projectOrderActivity = projectActivity(settings);
  for (const key of SECRET_SETTINGS) {
    delete result[key];
    if (Object.hasOwn(settings, key)) result[`has${key[0]!.toUpperCase()}${key.slice(1)}`] = Boolean(settings[key]);
  }
  result.projects = Array.isArray(settings.projects)
    ? settings.projects.filter(isRecord).map((project) => pick(project, PROJECT_FIELDS))
    : [];
  return result;
}

export function sanitizeSettingsUpdate(changes: Body): Settings {
  const result = pick(changes, WRITABLE_SETTINGS);
  if (Object.hasOwn(changes, 'projects')) {
    const projects = sanitizeProjectsUpdate(changes.projects);
    if (projects !== null) result.projects = projects;
  }
  return result;
}

/**
 * `hubProjectLayout` writes are patches for the same Hub: an empty `order` keeps the stored order and
 * `collapsed` entries merge per project. A different `hubId` replaces the layout (cross-Hub isolation).
 */
export function mergeHubProjectLayout(current: Settings, changes: Settings): Settings {
  const incoming = changes.hubProjectLayout;
  const stored = current.hubProjectLayout;
  if (isRecord(incoming) && ((Array.isArray(incoming.order) && incoming.order.length) || (isRecord(stored) && incoming.hubId !== stored.hubId))) {
    changes = { ...changes, projectOrderActivity: { since: Date.now(), byId: {} } };
  }
  if (!isRecord(incoming) || !isRecord(stored) || incoming.hubId !== stored.hubId) return changes;
  const order = Array.isArray(incoming.order) && incoming.order.length > 0 ? incoming.order : stored.order;
  const storedCollapsed = isRecord(stored.collapsed) ? stored.collapsed : {};
  const incomingCollapsed = isRecord(incoming.collapsed) ? incoming.collapsed : {};
  return { ...changes, hubProjectLayout: { ...incoming, order: Array.isArray(order) ? order : [], collapsed: { ...storedCollapsed, ...incomingCollapsed } } };
}

// Apply only the affected IDs under the settings lock. A late snapshot must not undo a newer drag.
export function promoteProjects(current: Settings, input: unknown, hubId?: string): Settings {
  if (!hubId || !isRecord(input) || !isRecord(input.activity)) throw fail(400, 'INVALID_PROJECT_ACTIVITY');
  const layout = isRecord(current.hubProjectLayout) ? current.hubProjectLayout : undefined;
  if (layout && layout.hubId !== hubId) throw fail(409, 'PROJECT_HUB_CHANGED');
  if (current.projectSortOrder && current.projectSortOrder !== 'manual' && current.projectSortOrder !== 'recent') return {};
  const { since, byId } = projectActivity(current);
  const order = new Set<string>(Array.isArray(layout?.order) ? layout.order : []);
  const rank = new Map<string, number>();
  for (const id of order) {
    const previous = byId[id];
    if (typeof previous === 'number' && previous > since) rank.set(id, previous);
  }
  const now = Date.now();
  let changed = false;
  for (const [id, stamp] of Object.entries(input.activity)) {
    if (!id.trim() || typeof stamp !== 'number' || !Number.isFinite(stamp)) throw fail(400, 'INVALID_PROJECT_ACTIVITY');
    const at = Math.min(stamp, now);
    if (at <= (rank.get(id) ?? since)) continue;
    rank.set(id, at);
    order.add(id);
    changed = true;
  }
  if (!changed) return {};
  return {
    projectOrderActivity: { since, byId: Object.fromEntries(rank) },
    hubProjectLayout: { collapsed: {}, ...layout, hubId, order: [...order].sort((a, b) => (rank.get(b) ?? 0) - (rank.get(a) ?? 0)) },
  };
}

const BOOTSTRAP_KEYS = [
  'themeId', 'themeVariant', 'useSystemTheme', 'lightThemeId', 'darkThemeId', 'uiLanguage', 'projects', 'activeProjectId',
  'lastDirectory', 'homeDirectory', 'pinnedDirectories', 'hubProjectLayout', 'typographySizes', 'defaultModel', 'defaultAgent',
  'defaultVariant',
];

const GLOBAL_TARGETS: Record<string, string[]> = {
  opencode: ['opencode.jsonc', 'opencode.json', 'config.json'],
  agents: ['AGENTS.md'],
  tui: ['tui.json', 'tui.jsonc'],
};

const loopbackUrl = (value: unknown): URL | null => {
  if (typeof value !== 'string' || !URL.canParse(value)) return null;
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
    && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? url : null;
};

const httpUrl = (value: string): string => {
  if (!URL.canParse(value) || !['http:', 'https:'].includes(new URL(value).protocol)) {
    throw fail(400, 'INVALID_BASE_URL');
  }
  return value;
};

/** Model discovery against a user-supplied provider endpoint; the key is only sent to that endpoint. */
export async function discoverCustomModels(input: Body, fetchImpl: typeof fetch): Promise<Array<{ id: string; name: string }>> {
  const pkg = text(input.package) || customProviderProtocols[0]!.package;
  const resolved = resolveCustomProviderURL(text(input.baseURL), pkg);
  if (!resolved) throw fail(400, 'INVALID_BASE_URL');
  const apiKey = text(input.apiKey);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (apiKey && pkg.includes('anthropic')) {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else if (apiKey && pkg.endsWith('/google')) {
    headers['x-goog-api-key'] = apiKey;
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  const response = await fetchImpl(resolved.modelsURL, { headers, redirect: 'manual', signal: AbortSignal.timeout(15_000) })
    .catch(() => null);
  if (!response?.ok) throw fail(502, 'model_discovery_failed', 'Unable to discover provider models');
  const payload = (await response.json().catch(() => null)) as { data?: unknown; models?: unknown } | null;
  const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : null;
  if (!list) throw fail(502, 'model_discovery_failed', 'Unable to discover provider models');
  return list.filter(isRecord).flatMap((model) => {
    const id = (text(model.id) || text(model.name)).replace(/^models\//, '');
    return id ? [{ id, name: text(model.display_name) || text(model.displayName) || id }] : [];
  });
}

const DEFAULT_YURI_GLOBAL_CONTENT = '{\n  "plugins": []\n}\n';

export function createConfigService(deps: ConfigServiceDeps) {
  const { config, settings, runtimeRequest } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const home = deps.homeDir ?? os.homedir();
  const userConfigDir = deps.opencodeConfigDir ?? process.env.OPENCODE_CONFIG_DIR ?? path.join(home, '.config', 'opencode');
  const yuriConfigDir = deps.yuriConfigDir ?? path.join(config.dataDir, 'yuri-config');
  const localYuriPath = yuriConfigFilePath(yuriConfigDir);
  const localPrivateTuiPath = path.join(yuriConfigDir, 'tui.jsonc');
  const nativeLocations = (): ConfigLocations => ({
    configDir: userConfigDir,
    customPath: process.env.OPENCODE_CONFIG ? path.resolve(process.env.OPENCODE_CONFIG) : null,
  });

  const ensureLocalMigrated = () => ensureLocalOpenCodeMigration(nativeLocations(), yuriConfigDir);
  let swarmMigrationInFlight: { config: SwarmConfigFeature; promise: Promise<void> } | null = null;
  const ensureSwarmMigrated = async (activeSwarm: SwarmConfigFeature): Promise<void> => {
    if (swarmMigrationInFlight && swarmMigrationInFlight.config === activeSwarm) {
      await swarmMigrationInFlight.promise;
      return;
    }
    const promise = ensureSwarmOpenCodeMigration(activeSwarm, nativeLocations(), {
      localYuriConfigDir: yuriConfigDir,
    })
      .then((res) => {
        if (res.migrated) deps.pluginHost?.refreshConfig?.('migration.swarm');
      })
      .finally(() => {
        if (swarmMigrationInFlight?.promise === promise) swarmMigrationInFlight = null;
      });
    swarmMigrationInFlight = { config: activeSwarm, promise };
    await promise;
  };

  let swarmConfig: SwarmConfigFeature | null = deps.swarmConfig ?? null;
  let runtimeModels: RuntimeModels | undefined;
  const setRuntimeModels = (models: RuntimeModels | undefined) => { runtimeModels = models; };
  const setSwarmConfig = (next: SwarmConfigFeature | null): void => {
    swarmConfig = next;
    deps.pluginHost?.setSwarmConfig?.(next);
    if (next) {
      void ensureSwarmMigrated(next).catch(() => {});
    }
  };
  if (swarmConfig) {
    deps.pluginHost?.setSwarmConfig?.(swarmConfig);
    void ensureSwarmMigrated(swarmConfig).catch(() => {});
  }
  const startedAt = new Date().toISOString();
  const version = deps.version ?? '0.5.0-alpha.1';

  const projectDirectory = async (ctx: RouteContext): Promise<string | null> => {
    const requested = requestDirectory(ctx);
    if (requested) {
      const target = expandPath(requested);
      if (!(await fsp.stat(target).catch(() => null))?.isDirectory()) throw fail(400, 'validation_error', 'Directory not found');
      return target;
    }
    const current = await settings.read();
    const activePath = localProjects(current).find((project) => project.id === current.activeProjectId)?.path ?? null;
    if (!activePath) return null;
    return (await fsp.stat(activePath).catch(() => null))?.isDirectory() ? activePath : null;
  };
  const userJson = () => deps.yuriConfigDir && !swarmConfig ? localYuriPath : undefined;
  const roots = async (ctx: RouteContext): Promise<entities.ConfigRoots> => ({ user: userConfigDir, userJson: userJson(), project: await projectDirectory(ctx) });

  const runtime = async (requestPath: string, init?: RequestInit): Promise<unknown> => {
    if (!runtimeRequest) throw fail(503, 'runtime_unavailable', 'Agent runtime is not available');
    const response = await runtimeRequest(requestPath, { ...init, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw fail(502, 'runtime_request_failed', 'Agent runtime request failed');
    return response.status === 204 ? null : response.json();
  };

  const runtimeInfo = async () => {
    try {
      const info = (await runtime('/api/info')) as { version?: unknown };
      const serveVersion = text(info?.version).replace(/^v/, '') || null;
      return { reachable: true, version: serveVersion };
    } catch {
      return { reachable: false, version: null };
    }
  };
  const contract = (info: { reachable: boolean; version: string | null }) => ({
    reachable: info.reachable,
    serveVersion: info.version,
    pinnedVersion: config.opencodeMode === 'shared-service' ? null : config.opencodePinnedVersion,
    protocolCompatible: info.reachable && Boolean(info.version?.startsWith('2.')),
    executionAllowed: info.reachable && Boolean(info.version?.startsWith('2.')),
    ownership: config.opencodeMode === 'shared-service' ? 'shared-service' : 'bundled',
  });

  const configPaths = async (ctx: RouteContext) => {
    const project = await projectDirectory(ctx);
    return {
      user: userJson() ?? await entities.configFile(userConfigDir),
      project: project ? await entities.configFile(entities.projectConfigDir(project)) : null,
      custom: process.env.OPENCODE_CONFIG || null,
    };
  };

  const providerSources = async (providerId: string, ctx: RouteContext) => {
    const paths = await configPaths(ctx);
    const sources: Record<string, { exists: boolean; path: string | null }> = { auth: { exists: false, path: null } };
    for (const [scope, file] of Object.entries(paths)) {
      const providers = file ? (await entities.readJsonc(file)).providers : undefined;
      sources[scope] = { exists: isRecord(providers) && Object.hasOwn(providers, providerId), path: file };
    }
    return sources;
  };

  const credentials = async () => {
    const result = await runtime('/api/credential');
    const list = Array.isArray(result) ? result : isRecord(result) && Array.isArray(result.data) ? result.data : null;
    if (!list) throw fail(502, 'credential_list_unavailable', 'Unable to read credentials');
    return list.filter(isRecord);
  };

  const createCustomProvider = async (input: Body, ctx: RouteContext) => {
    const provider = input.config;
    if (!isRecord(provider) || !text(provider.name) || !customProviderProtocols.some((entry) => entry.package === provider.package)
      || Object.keys(provider).some((key) => !['name', 'package', 'settings', 'models'].includes(key))
      || !isRecord(provider.settings) || Object.keys(provider.settings).some((key) => key !== 'baseURL')
      || !isRecord(provider.models) || !Object.keys(provider.models).length) {
      throw fail(400, 'INVALID_PROVIDER');
    }
    const baseURL = text(provider.settings.baseURL);
    if (!resolveCustomProviderURL(baseURL, text(provider.package))) throw fail(400, 'INVALID_BASE_URL');
    if (Object.keys(provider.models).some((id) => /[\s#]/.test(id) || ['__proto__', 'constructor', 'prototype'].includes(id))) {
      throw fail(400, 'INVALID_MODELS');
    }
    const requested = text(input.providerId);
    if (requested && !/^custom-[a-z0-9-]{1,80}$/.test(requested)) throw fail(400, 'INVALID_PROVIDER');

    const activeSwarm = swarmConfig;
    if (activeSwarm) {
      const used = new Set(Object.keys(activeSwarm.getSnapshot().config.providers));
      const slug = text(provider.name).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 80).replace(/^-+|-+$/g, '') || 'custom-provider';
      let providerId = requested || slug;
      if (requested && used.has(requested)) throw fail(409, 'PROVIDER_EXISTS');
      for (let suffix = 2; used.has(providerId); suffix++) providerId = `${slug}-${suffix}`;
      const apiKey = text(input.apiKey);
      const secretRef = apiKey ? `provider/${providerId}` : undefined;
      if (secretRef) {
        const auth = activeSwarm.checkAuthorization({ action: 'use_secret', secretRef });
        if (!auth.allowed) throw fail(403, 'SECRET_ACCESS_DENIED', auth.reason ?? 'Cannot store secret on this device');
      }
      const patchRes = await activeSwarm.patch({
        scope: 'shared',
        operationId: nextSwarmOpId(`provider-create-${providerId}`),
        changes: {
          providers: {
            [providerId]: buildSwarmCustomProviderConfig(baseURL, provider, secretRef),
          },
        },
      });
      assertPatchOk(patchRes);
      if (apiKey && secretRef) {
        await activeSwarm.putSecret({ secretRef, value: apiKey, providerId });
      }
      return { providerId };
    }

    const file = userJson() ?? await entities.configFile(userConfigDir);
    const existing = (await entities.readJsonc(file)).providers;
    const used = new Set(Object.keys(isRecord(existing) ? existing : {}));
    const slug = text(provider.name).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 80).replace(/^-+|-+$/g, '') || 'custom-provider';
    let providerId = requested || slug;
    if (requested && used.has(requested)) throw fail(409, 'PROVIDER_EXISTS');
    for (let suffix = 2; used.has(providerId); suffix++) providerId = `${slug}-${suffix}`;
    const apiKey = text(input.apiKey);
    // Keys only enter the runtime credential store, never the config file.
    if (apiKey) {
      const location = await projectDirectory(ctx);
      await runtime('/api/credential', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(location ? { 'x-opencode-directory': encodeURIComponent(location) } : {}) },
        body: JSON.stringify({ integrationID: providerId, label: provider.name, value: { type: 'key', key: apiKey }, activate: true }),
      }).catch((error) => {
        throw fail(502, 'PROVIDER_CREDENTIAL_FAILED', error instanceof Error ? 'PROVIDER_CREDENTIAL_FAILED' : String(error));
      });
    }
    await entities.writeJsonc(file, ['providers', providerId], provider);
    return { providerId };
  };

  const register = (router: GatewayRouter) => {
    const readSettings = async (): Promise<Settings> => {
      const current = await settings.read();
      const formatted = { ...formatSettingsResponse(current), projectOrderActivity: projectActivity(current) };
      return swarmConfig ? overlaySharedPreferences(formatted, swarmConfig) : formatted;
    };
    const bootstrap = async () => {
      const all = await readSettings();
      return {
        schemaVersion: 1,
        ...Object.fromEntries(BOOTSTRAP_KEYS.filter((key) => key in all).map((key) => [key, all[key]])),
      };
    };
    router.get('/api/config/settings', route(async (ctx) => json(ctx.query.get('bootstrap') === 'true' ? await bootstrap() : await readSettings())));
    router.get('/api/config/settings/bootstrap', route(async () => json(await bootstrap())));
    router.put('/api/config/settings', route(async (ctx) => {
      const input = await body(ctx, 10 * 1024 * 1024);
      let changes = sanitizeSettingsUpdate(input);
      const updated = await settings.persist((current) => (changes = input.promoteProjects === undefined
        ? mergeHubProjectLayout(current, changes) : promoteProjects(current, input.promoteProjects, deps.hubId)));
      const activeSwarm = swarmConfig;
      if (activeSwarm && input.promoteProjects === undefined) {
        const sharedPrefs = extractSharedPreferences(changes);
        if (Object.keys(sharedPrefs).length > 0) {
          assertPatchOk(await activeSwarm.patch({
            scope: 'shared',
            operationId: nextSwarmOpId('settings'),
            changes: { preferences: sharedPrefs },
          }));
        }
      }
      await deps.onSettingsUpdated?.(changes);
      const formatted = formatSettingsResponse(updated);
      return json(activeSwarm ? overlaySharedPreferences(formatted, activeSwarm) : formatted);
    }));

    const globalTarget = async (target: string) => {
      const names = Object.hasOwn(GLOBAL_TARGETS, target) ? GLOBAL_TARGETS[target]! : null;
      if (!names) return null;
      for (const fileName of names) {
        const filePath = path.join(userConfigDir, fileName);
        if (await fsp.stat(filePath).catch(() => null)) return { fileName, filePath, exists: true };
      }
      const fileName = target === 'opencode' ? 'opencode.json' : names[0]!;
      return { fileName, filePath: path.join(userConfigDir, fileName), exists: false };
    };
    router.get('/api/config/global', route(async () => {
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        await ensureSwarmMigrated(activeSwarm);
        const fileName = path.basename(activeSwarm.configPath);
        const targets: Array<{ target: string; fileName: string }> = [
          { target: 'yuri', fileName },
        ];
        const hasSwarmAgents = typeof activeSwarm.getSnapshot().config.preferences.agentsMd === 'string';
        const nativeAgents = await globalTarget('agents');
        if (hasSwarmAgents || nativeAgents?.exists) targets.push({ target: 'agents', fileName: 'AGENTS.md' });
        const hasYuriTui = Boolean(await fsp.stat(swarmPrivateTuiPath(activeSwarm)).catch(() => null));
        const nativeTui = await globalTarget('tui');
        if (hasYuriTui) targets.push({ target: 'tui', fileName: 'tui.jsonc' });
        else if (nativeTui?.exists) targets.push({ target: 'tui', fileName: nativeTui.fileName });
        return json({ targets });
      }
      ensureLocalMigrated();
      const targets: Array<{ target: string; fileName: string }> = [
        { target: 'yuri', fileName: 'yuri.jsonc' },
      ];
      const nativeAgents = await globalTarget('agents');
      if (nativeAgents?.exists) targets.push({ target: 'agents', fileName: nativeAgents.fileName });
      const hasLocalTui = Boolean(await fsp.stat(localPrivateTuiPath).catch(() => null));
      const nativeTui = await globalTarget('tui');
      if (hasLocalTui) targets.push({ target: 'tui', fileName: 'tui.jsonc' });
      else if (nativeTui?.exists) targets.push({ target: 'tui', fileName: nativeTui.fileName });
      return json({ targets });
    }));
    router.get('/api/config/global/:target', route(async (ctx) => {
      const targetName = ctx.params.target!;
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        if (targetName === 'yuri' || targetName === 'opencode') {
          await ensureSwarmMigrated(activeSwarm);
          const raw = activeSwarm.readRawFile();
          return json({ target: targetName, fileName: raw.fileName, content: raw.content });
        }
        if (targetName === 'agents') {
          const shared = activeSwarm.getSnapshot().config.preferences.agentsMd;
          if (typeof shared === 'string') {
            return json({ target: 'agents', fileName: 'AGENTS.md', content: shared });
          }
          const nativeAgents = await globalTarget('agents');
          if (!nativeAgents?.exists) throw fail(404, 'not_found', 'AGENTS.md does not exist');
          return json({ target: 'agents', fileName: nativeAgents.fileName, content: await fsp.readFile(nativeAgents.filePath, 'utf8') });
        }
        if (targetName === 'tui') {
          const privateTui = swarmPrivateTuiPath(activeSwarm);
          if (await fsp.stat(privateTui).catch(() => null)) {
            return json({ target: 'tui', fileName: 'tui.jsonc', content: await fsp.readFile(privateTui, 'utf8') });
          }
          const nativeTui = await globalTarget('tui');
          if (!nativeTui?.exists) throw fail(404, 'not_found', 'tui.json does not exist');
          return json({ target: 'tui', fileName: nativeTui.fileName, content: await fsp.readFile(nativeTui.filePath, 'utf8') });
        }
        throw fail(404, 'not_found', 'Global configuration file does not exist');
      }
      if (targetName === 'yuri' || targetName === 'opencode') {
        ensureLocalMigrated();
        const content = await fsp.readFile(localYuriPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return DEFAULT_YURI_GLOBAL_CONTENT;
          throw error;
        });
        return json({ target: targetName, fileName: 'yuri.jsonc', content });
      }
      if (targetName === 'tui') {
        if (await fsp.stat(localPrivateTuiPath).catch(() => null)) {
          return json({ target: 'tui', fileName: 'tui.jsonc', content: await fsp.readFile(localPrivateTuiPath, 'utf8') });
        }
        const nativeTui = await globalTarget('tui');
        if (!nativeTui?.exists) throw fail(404, 'not_found', 'tui.json does not exist');
        return json({ target: 'tui', fileName: nativeTui.fileName, content: await fsp.readFile(nativeTui.filePath, 'utf8') });
      }
      const target = await globalTarget(targetName);
      if (!target) throw fail(404, 'not_found', 'Global configuration file does not exist');
      if (!target.exists) throw fail(404, 'not_found', `${target.fileName} does not exist`);
      const content = await fsp.readFile(target.filePath, 'utf8');
      return json({ target: targetName, fileName: target.fileName, content });
    }));
    router.put('/api/config/global/:target', route(async (ctx) => {
      const targetName = ctx.params.target!;
      const content = (await body(ctx, 4 * 1024 * 1024)).content;
      if (typeof content !== 'string') throw fail(400, 'validation_error', 'content is required');
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        if (targetName === 'yuri' || targetName === 'opencode') {
          await ensureSwarmMigrated(activeSwarm);
          assertPatchOk(await activeSwarm.commitRawFile(content, nextSwarmOpId(`global-${targetName}`)));
          deps.pluginHost?.refreshConfig?.(`global.${targetName}`);
          return json({ target: targetName, fileName: path.basename(activeSwarm.configPath), content, requiresManualRestart: false, application: 'watch' });
        }
        if (targetName === 'agents') {
          assertPatchOk(await activeSwarm.patch({
            scope: 'shared',
            operationId: nextSwarmOpId('global-agents'),
            changes: { preferences: { agentsMd: content } },
          }));
          return json({ target: 'agents', fileName: 'AGENTS.md', content, requiresManualRestart: false, application: 'watch' });
        }
        if (targetName === 'tui') {
          const { parse } = await import('jsonc-parser');
          const errors: never[] = [];
          if (!isRecord(parse(content, errors, { allowTrailingComma: true })) || errors.length) {
            throw fail(400, 'validation_error', 'Configuration must be a valid JSON object');
          }
          await writeFileAtomic(swarmPrivateTuiPath(activeSwarm), content, 0o600);
          return json({ target: 'tui', fileName: 'tui.jsonc', content, requiresManualRestart: false, application: 'watch' });
        }
        throw fail(404, 'not_found', 'Unknown global configuration target');
      }
      if (targetName === 'yuri' || targetName === 'opencode') {
        ensureLocalMigrated();
        const { parse } = await import('jsonc-parser');
        const errors: never[] = [];
        const parsed: unknown = parse(content.replace(/^\uFEFF/, ''), errors, { allowTrailingComma: true });
        if (!isRecord(parsed) || errors.length) {
          throw fail(400, 'validation_error', 'Configuration must be a valid JSON object');
        }
        if (parsed.version !== undefined && parsed.version !== 1) {
          throw fail(400, 'validation_error', 'Unsupported yuri.jsonc schema version');
        }
        await writeFileAtomic(localYuriPath, content, 0o600);
        deps.pluginHost?.refreshConfig?.(`global.${targetName}`);
        return json({ target: targetName, fileName: 'yuri.jsonc', content, requiresManualRestart: false, application: 'watch' });
      }
      if (targetName === 'tui') {
        const { parse } = await import('jsonc-parser');
        const errors: never[] = [];
        if (!isRecord(parse(content, errors, { allowTrailingComma: true })) || errors.length) {
          throw fail(400, 'validation_error', 'Configuration must be a valid JSON object');
        }
        await writeFileAtomic(localPrivateTuiPath, content, 0o600);
        return json({ target: 'tui', fileName: 'tui.jsonc', content, requiresManualRestart: false, application: 'watch' });
      }
      const target = await globalTarget(targetName);
      if (!target) throw fail(404, 'not_found', 'Unknown global configuration target');
      if (/\.jsonc?$/.test(target.fileName)) {
        const { parse } = await import('jsonc-parser');
        const errors: never[] = [];
        if (!isRecord(parse(content, errors, { allowTrailingComma: true })) || errors.length) {
          throw fail(400, 'validation_error', 'Configuration must be a valid JSON object');
        }
      }
      await writeFileAtomic(target.filePath, content);
      return json({ target: targetName, fileName: target.fileName, content, requiresManualRestart: false, application: 'watch' });
    }));

    router.get('/api/config/catalog/providers', route(async (ctx) => {
      const active = runtimeModels;
      if (active) {
        const result = await active.catalog();
        if (active !== runtimeModels) throw fail(409, 'workspace_changed', 'Workspace changed during model discovery');
        return json({ schemaVersion: 1, providers: result.providers, ...(result.partial ? {partial:true} : {}) });
      }
      const directory = await projectDirectory(ctx);
      const query = directory ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : '';
      const loadCatalog = async (q: string) => {
        const [providers, models] = (await Promise.all([runtime(`/api/provider${q}`), runtime(`/api/model${q}`)])) as Array<{ data?: unknown }>;
        if (!Array.isArray(providers?.data) || !Array.isArray(models?.data)) throw fail(502, 'catalog_unavailable', 'Provider catalog is unavailable');
        const modelList = models.data.filter(isRecord);
        const modelsByProvider = new Map<string, Array<[string, Body]>>();
        for (const { request: _r, settings: _s, headers: _h, ...model } of modelList) {
          const pid = typeof model.providerID === 'string' ? model.providerID : '';
          const mid = typeof model.id === 'string' ? model.id : '';
          if (!pid || !mid) continue;
          let bucket = modelsByProvider.get(pid);
          if (!bucket) {
            bucket = [];
            modelsByProvider.set(pid, bucket);
          }
          bucket.push([mid, model]);
        }
        return providers.data.filter(isRecord).map(({ request: _request, settings: _settings, headers: _headers, ...provider }) => ({
          ...provider,
          models: Object.fromEntries(modelsByProvider.get(typeof provider.id === 'string' ? provider.id : '') ?? []),
        }));
      };
      const hasCatalogModels = (rows: ReadonlyArray<{ models: Record<string, Body> }>) =>
        rows.some((provider) => Object.keys(provider.models).length > 0);
      let providers: Array<Body & { models: Record<string, Body> }> = [];
      let partial = false;
      let scopedError: unknown = null;
      try {
        providers = await loadCatalog(query);
      } catch (error) {
        if (!directory) throw error;
        scopedError = error;
      }
      // Cold directories in OpenCode v2 may fail briefly or return an empty provider/model list while warming;
      // fall back to the global catalog and flag `partial: true` so clients render models immediately and refresh once warm.
      if (directory && (scopedError !== null || !hasCatalogModels(providers))) {
        const fallback = await loadCatalog('').catch(() => []);
        if (hasCatalogModels(fallback) || (scopedError === null && providers.length === 0 && fallback.length > 0)) {
          providers = fallback;
          partial = true;
          scopedError = null;
        }
      }
      if (scopedError !== null) throw scopedError;
      return json({
        schemaVersion: 1,
        providers,
        ...(partial ? { partial: true } : {}),
      });
    }));
    router.put('/api/config/providers/model', route(async (ctx) => {
      const input = await body(ctx);
      const providerId = entities.entityName(input.providerId);
      const modelId = required(input.modelId, 'modelId');
      if (/[\s#]/.test(modelId) || ['__proto__', 'constructor', 'prototype'].includes(modelId)
        || typeof input.name !== 'string' || typeof input.tools !== 'boolean' || typeof input.vision !== 'boolean'
        || !Array.isArray(input.inputModalities)) throw fail(400, 'INVALID_MODEL');
      const rawModalities = input.inputModalities;
      const modelName = input.name.trim() || modelId;
      const buildModelEntry = (existing: Body) => {
        const limit: Body = { ...(existing.limit as Body | undefined) };
        for (const key of ['context', 'output'] as const) {
          const value = input[key];
          if (value === null) delete limit[key];
          else if (Number.isSafeInteger(value) && (value as number) > 0) limit[key] = value;
          else throw fail(400, 'INVALID_MODEL');
        }
        const modalities = rawModalities.filter((value): value is string => ['text', 'audio', 'video', 'pdf'].includes(value as string));
        return {
          ...existing,
          name: modelName,
          limit,
          capabilities: { ...(existing.capabilities as Body | undefined), tools: input.tools, input: input.vision ? [...modalities, 'image'] : modalities },
        };
      };

      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const snap = activeSwarm.getSnapshot().config;
        const existingProvider = snap.providers[providerId];
        if (existingProvider) {
          const opts = isRecord(existingProvider.options) ? existingProvider.options : {};
          const models = isRecord(opts.models) ? opts.models : {};
          const existingModel = isRecord(models[modelId]) ? (models[modelId] as Body) : {};
          const nextModel = buildModelEntry(existingModel);
          assertPatchOk(await activeSwarm.patch({
            scope: 'shared',
            operationId: nextSwarmOpId(`provider-model-${providerId}-${modelId}`),
            changes: {
              providers: {
                [providerId]: {
                  ...existingProvider,
                  options: { ...opts, models: { ...models, [modelId]: nextModel } },
                },
              },
            },
          }));
          return json({ providerId, modelId });
        }
        const prevMap = isRecord(snap.preferences.providerModels) ? (snap.preferences.providerModels as Record<string, unknown>) : {};
        const prevProv = isRecord(prevMap[providerId]) ? (prevMap[providerId] as Record<string, unknown>) : {};
        const existingModel = isRecord(prevProv[modelId]) ? (prevProv[modelId] as Body) : {};
        const nextModel = buildModelEntry(existingModel);
        assertPatchOk(await activeSwarm.patch({
          scope: 'shared',
          operationId: nextSwarmOpId(`provider-model-${providerId}-${modelId}`),
          changes: {
            preferences: {
              providerModels: {
                ...prevMap,
                [providerId]: { ...prevProv, [modelId]: nextModel },
              },
            },
          },
        }));
        return json({ providerId, modelId });
      }

      const file = userJson() ?? await entities.configFile(userConfigDir);
      const current = (await entities.readJsonc(file)).providers as Record<string, { models?: Record<string, Body> }> | undefined;
      const existing = current?.[providerId]?.models?.[modelId] ?? {};
      await entities.writeJsonc(file, ['providers', providerId, 'models', modelId], buildModelEntry(existing));
      return json({ providerId, modelId });
    }));
    router.post('/api/config/providers/custom', route(async (ctx) => json(await createCustomProvider(await body(ctx), ctx))));
    router.post('/api/config/providers/custom/models', route(async (ctx) => json({ models: await discoverCustomModels(await body(ctx), fetchImpl) })));
    router.get('/api/config/providers/sources', route(async (ctx) => {
      const paths = await configPaths(ctx);
      const directory = await projectDirectory(ctx);
      const query = directory ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : '';
      const readScopeProviders = async (file: string | null): Promise<Set<string>> => {
        if (!file) return new Set();
        const doc = await entities.readJsonc(file);
        const ids = new Set<string>();
        for (const key of ['providers', 'provider'] as const) {
          const block = doc[key];
          if (isRecord(block)) for (const id of Object.keys(block)) ids.add(id);
        }
        return ids;
      };
      const [userIds, projectIds, customIds, providerReply, integrationReply] = await Promise.all([
        readScopeProviders(paths.user),
        readScopeProviders(paths.project),
        readScopeProviders(paths.custom),
        runtime(`/api/provider${query}`).catch(() => ({ data: [] })),
        runtime(`/api/integration${query}`).catch(() => ({ data: [] })),
      ]);
      const runtimeProviders = isRecord(providerReply) && Array.isArray(providerReply.data) ? providerReply.data.filter(isRecord) : [];
      const integrations = isRecord(integrationReply) && Array.isArray(integrationReply.data) ? integrationReply.data.filter(isRecord) : [];
      const integrationById = new Map<string, Body>();
      for (const item of integrations) {
        const id = text(item.id);
        if (id) integrationById.set(id, item);
      }
      const allIds = new Set<string>([...userIds, ...projectIds, ...customIds]);
      const activeSwarm = swarmConfig;
      const swarmProviderIds = new Set<string>();
      const swarmSecretRefs = new Set<string>();
      if (activeSwarm) {
        for (const p of activeSwarm.listProviders()) {
          allIds.add(p.providerId);
          swarmProviderIds.add(p.providerId);
        }
        for (const s of activeSwarm.listSecrets()) {
          if (s.hasLocalValue) swarmSecretRefs.add(s.secretRef);
        }
      }
      const providerById = new Map<string, Body>();
      for (const item of runtimeProviders) {
        const id = text(item.id);
        if (id) {
          allIds.add(id);
          providerById.set(id, item);
        }
      }
      const out: Record<string, Body> = {};
      for (const id of allIds) {
        const files: Array<{ scope: 'user' | 'project' | 'custom'; path: string }> = [];
        const hasSwarmUser = Boolean(activeSwarm && swarmProviderIds.has(id));
        const hasUser = hasSwarmUser || (userIds.has(id) && Boolean(paths.user));
        const userPath = hasSwarmUser ? activeSwarm!.configPath : hasUser ? paths.user : null;
        const hasProject = projectIds.has(id) && Boolean(paths.project);
        const hasCustom = customIds.has(id) && Boolean(paths.custom);
        if (hasUser && userPath) files.push({ scope: 'user', path: userPath });
        if (hasProject && paths.project) files.push({ scope: 'project', path: paths.project });
        if (hasCustom && paths.custom) files.push({ scope: 'custom', path: paths.custom });
        const prov = providerById.get(id);
        const integrationID = text(prov?.integrationID) || id;
        const integration = integrationById.get(integrationID);
        const connections = Array.isArray(integration?.connections) ? integration.connections.filter(isRecord) : [];
        const swarmProvider = activeSwarm?.getProvider(id);
        const hasSwarmKey = Boolean(swarmProvider?.secretRef && (swarmSecretRefs.has(swarmProvider.secretRef) || swarmProvider.credentialVersion > 0));
        const hasOAuth = connections.some((c) => c.type === 'credential' && c.method === 'oauth');
        const hasExternal = connections.some((c) => c.type === 'credential' && c.method === 'external');
        const hasKey = hasSwarmKey || connections.some((c) => c.type === 'credential' && (c.method === 'key' || c.method === 'api'));
        const hasEnv = connections.some((c) => c.type === 'env');
        const authType = hasOAuth ? 'oauth' : hasExternal ? 'external' : hasKey ? 'api' : hasEnv ? 'env' : undefined;
        const origin = files.length > 0 ? 'config' : prov?.source === 'builtin' ? 'builtin' : 'runtime';
        out[id] = {
          auth: { exists: Boolean(authType), ...(authType ? { type: authType } : {}) },
          user: { exists: hasUser, path: userPath },
          project: { exists: hasProject, path: hasProject ? paths.project : null },
          custom: { exists: hasCustom, path: hasCustom ? paths.custom : null },
          files,
          origin,
        };
      }
      return json(out);
    }));
    router.get('/api/provider/:providerId/source', route(async (ctx) => {
      const providerId = ctx.params.providerId!;
      const sources = await providerSources(providerId, ctx);
      const activeSwarm = swarmConfig;
      const swarmProv = activeSwarm?.getProvider(providerId);
      if (swarmProv && activeSwarm) {
        sources.user = { exists: true, path: activeSwarm.configPath };
      }
      const hasRuntimeCred = (await credentials().catch(() => [])).some((entry) => entry.integrationID === providerId);
      const hasSwarmCred = Boolean(
        swarmProv?.secretRef && activeSwarm?.listSecrets().some((s) => s.secretRef === swarmProv.secretRef && s.hasLocalValue),
      );
      sources.auth!.exists = hasSwarmCred || hasRuntimeCred;
      return json({ providerId, sources });
    }));
    router.delete('/api/provider/:providerId/auth', route(async (ctx) => {
      const providerId = entities.entityName(ctx.params.providerId);
      const scope = ctx.query.get('scope') || 'auth';
      if (!['auth', 'config', 'user', 'project', 'custom', 'all'].includes(scope)) throw fail(400, 'validation_error', 'Invalid scope');
      let removed = false;
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const existingProv = activeSwarm.getProvider(providerId);
        if (scope === 'auth' || scope === 'all') {
          const ref = existingProv?.secretRef ?? `provider/${providerId}`;
          if (await activeSwarm.deleteSecret(ref)) removed = true;
        }
        if (scope !== 'auth') {
          if (existingProv) {
            assertPatchOk(await activeSwarm.patch({
              scope: 'shared',
              operationId: nextSwarmOpId(`provider-del-${providerId}`),
              changes: { providers: { [providerId]: null } },
            }));
            removed = true;
          }
          const dir = await projectDirectory(ctx);
          const projectId = await resolveSwarmProjectId(dir, settings);
          if (projectId && activeSwarm.getSnapshot().config.projects?.[projectId]?.providers?.[providerId]) {
            assertPatchOk(await activeSwarm.patch({
              scope: 'project',
              projectId,
              operationId: nextSwarmOpId(`provider-proj-del-${providerId}`),
              changes: { providers: { [providerId]: null } },
            }));
            removed = true;
          }
        }
        return json({ success: true, removed, requiresReload: false, message: removed ? 'Provider disconnected successfully' : 'Provider was not connected' });
      }
      if (scope === 'auth' || scope === 'all') {
        for (const entry of await credentials()) {
          if (entry.integrationID !== providerId) continue;
          await runtime(`/api/credential/${encodeURIComponent(String(entry.id))}`, { method: 'DELETE' });
          removed = true;
        }
      }
      if (scope !== 'auth') {
        const paths = await configPaths(ctx);
        const targets = scope === 'all' || scope === 'config' ? Object.values(paths) : [paths[scope as keyof typeof paths]];
        for (const file of targets) {
          if (!file) continue;
          const providers = (await entities.readJsonc(file)).providers;
          if (!isRecord(providers) || !Object.hasOwn(providers, providerId)) continue;
          await entities.writeJsonc(file, ['providers', providerId], undefined);
          removed = true;
        }
      }
      return json({ success: true, removed, requiresReload: false, message: removed ? 'Provider disconnected successfully' : 'Provider was not connected' });
    }));

    const saved = { success: true, requiresReload: false, application: 'watch' };
    const scopeOf = (value: unknown): entities.Scope => (value === 'project' ? 'project' : 'user');
    /** `scope` routes the write; `native` carries OpenCode fields. Neither is a stored field. */
    const entityFields = ({ scope: _scope, native, ...rest }: Body): Body => (isRecord(native) ? { ...rest, ...native } : rest);
    const emptySources = () => ({
      md: { exists: false, path: null, scope: null, fields: [] as string[] },
      json: { exists: false, path: null, scope: null, fields: [] as string[] },
    });
    const describeMetadata = async (kind: entities.MarkdownKind, name: string, context: entities.ConfigRoots, projectId?: string) => {
      if (!entities.isEntityName(name)) {
        return { name, scope: null, isBuiltIn: true, sources: emptySources() };
      }
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const found = locateSwarmEntity(activeSwarm, kind.directory, name, projectId);
        if (found) {
          return {
            name,
            scope: found.scope,
            isBuiltIn: false,
            sources: {
              md: { exists: false, path: null, scope: null, fields: [] as string[] },
              json: { exists: true, path: activeSwarm.configPath, scope: found.scope, fields: Object.keys(found.value) },
            },
          };
        }
      }
      return entities.describeEntity(kind, name, context);
    };
    const markdownRoutes = (segment: string, kind: entities.MarkdownKind) => {
      const base = `/api/config/${segment}`;
      router.post(`${base}/metadata`, route(async (ctx) => {
        const input = await body(ctx);
        const context = await roots(ctx);
        const projectId = swarmConfig ? await resolveSwarmProjectId(context.project, settings) : undefined;
        if (segment === 'commands' && input.catalog === true) {
          const query = context.project ? `?location%5Bdirectory%5D=${encodeURIComponent(context.project)}` : '';
          const raw = await runtime(`/api/command${query}`).catch(() => ({ data: [] }));
          const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.data) ? raw.data : [];
          const seen = new Set<string>();
          const commands = await Promise.all(
            list
              .filter(isRecord)
              .filter((cmd) => cmd.source !== 'skill' && typeof cmd.name === 'string' && cmd.name.trim())
              .map(async (cmd) => {
                const name = String(cmd.name).trim();
                seen.add(name);
                const described = await describeMetadata(kind, name, context, projectId);
                return {
                  name,
                  description: typeof cmd.description === 'string' ? cmd.description : undefined,
                  agent: typeof cmd.agent === 'string' ? cmd.agent : null,
                  model: typeof cmd.model === 'string' ? cmd.model : null,
                  source: typeof cmd.source === 'string' ? cmd.source : null,
                  scope: described.scope,
                  isBuiltIn: described.isBuiltIn,
                  reference: described.sources.md.exists && described.sources.md.path ? described.sources.md.path : name,
                };
              }),
          );
          if (swarmConfig) {
            const snap = swarmConfig.getSnapshot(projectId).config.commands;
            for (const [name, entry] of Object.entries(snap)) {
              if (seen.has(name) || !isRecord(entry)) continue;
              const described = await describeMetadata(kind, name, context, projectId);
              commands.push({
                name,
                description: typeof entry.description === 'string' ? entry.description : undefined,
                agent: typeof entry.agent === 'string' ? entry.agent : null,
                model: typeof entry.model === 'string' ? entry.model : null,
                source: 'yuri',
                scope: described.scope,
                isBuiltIn: false,
                reference: name,
              });
            }
          }
          return json({ commands });
        }
        const names = [
          ...new Set(
            (Array.isArray(input.names) ? input.names : [])
              .filter((candidate): candidate is string => typeof candidate === 'string')
              .map((candidate) => candidate.trim())
              .filter(Boolean),
          ),
        ].slice(0, 500);
        const entries = await Promise.all(names.map(async (name) => [name, await describeMetadata(kind, name, context, projectId)] as const));
        return json({ [segment]: Object.fromEntries(entries) });
      }));
      router.get(`${base}/:name`, route(async (ctx) => {
        const name = entities.entityName(ctx.params.name);
        const context = await roots(ctx);
        const projectId = swarmConfig ? await resolveSwarmProjectId(context.project, settings) : undefined;
        return json(await describeMetadata(kind, name, context, projectId));
      }));
      router.get(`${base}/:name/config`, route(async (ctx) => {
        const name = entities.entityName(ctx.params.name);
        const context = await roots(ctx);
        const activeSwarm = swarmConfig;
        if (activeSwarm) {
          const projectId = await resolveSwarmProjectId(context.project, settings);
          const found = locateSwarmEntity(activeSwarm, kind.directory, name, projectId);
          if (found) {
            return json({ source: 'json', scope: found.scope, config: found.value });
          }
        }
        return json(await entities.entityConfig(kind, name, context));
      }));
      router.post(`${base}/:name`, route(async (ctx) => {
        const input = await body(ctx);
        const name = entities.entityName(ctx.params.name);
        const context = await roots(ctx);
        const reqScope = scopeOf(input.scope);
        const activeSwarm = swarmConfig;
        if (activeSwarm) {
          if (reqScope === 'project' && !context.project) throw fail(400, 'validation_error', 'directory is required for project scope');
          const projectId = reqScope === 'project' ? await resolveSwarmProjectId(context.project, settings) : undefined;
          const existing = locateSwarmEntity(activeSwarm, kind.directory, name, projectId);
          if (existing && (reqScope === 'user' || existing.scope === 'project')) {
            throw fail(409, 'already_exists', `${name} already exists`);
          }
          const stored = mergeEntityFieldsForSwarm(kind, {}, entityFields(input));
          assertPatchOk(await activeSwarm.patch({
            scope: reqScope === 'project' && projectId ? 'project' : 'shared',
            ...(reqScope === 'project' && projectId ? { projectId } : {}),
            operationId: nextSwarmOpId(`${kind.directory}-create-${name}`),
            changes: { [kind.directory]: { [name]: stored } },
          }));
          return json(saved);
        }
        await entities.createEntity(kind, name, entityFields(input), context, reqScope);
        return json(saved);
      }));
      router.patch(`${base}/:name`, route(async (ctx) => {
        const input = await body(ctx);
        const name = entities.entityName(ctx.params.name);
        const context = await roots(ctx);
        const activeSwarm = swarmConfig;
        if (activeSwarm) {
          const reqScope = input.scope === 'project' ? 'project' : input.scope === 'user' ? 'user' : undefined;
          const projectId = await resolveSwarmProjectId(context.project, settings);
          const found = locateSwarmEntity(activeSwarm, kind.directory, name, projectId);
          const baseConfig = found
            ? found.value
            : (await entities.entityConfig(kind, name, context).catch(() => ({ config: {} }))).config;
          const targetScope = reqScope ?? found?.scope ?? 'user';
          if (targetScope === 'project' && !projectId) {
            throw fail(400, 'validation_error', 'directory is required for project scope');
          }
          const merged = mergeEntityFieldsForSwarm(kind, isRecord(baseConfig) ? baseConfig : {}, entityFields(input));
          assertPatchOk(await activeSwarm.patch({
            scope: targetScope === 'project' && projectId ? 'project' : 'shared',
            ...(targetScope === 'project' && projectId ? { projectId } : {}),
            operationId: nextSwarmOpId(`${kind.directory}-update-${name}`),
            changes: { [kind.directory]: { [name]: merged } },
          }));
          return json(saved);
        }
        await entities.updateEntity(kind, name, entityFields(input), context);
        return json(saved);
      }));
      router.delete(`${base}/:name`, route(async (ctx) => {
        const name = entities.entityName(ctx.params.name);
        const context = await roots(ctx);
        const activeSwarm = swarmConfig;
        if (activeSwarm) {
          const projectId = await resolveSwarmProjectId(context.project, settings);
          const found = locateSwarmEntity(activeSwarm, kind.directory, name, projectId);
          if (!found) {
            const nativeDesc = await entities.describeEntity(kind, name, context);
            if (!nativeDesc.isBuiltIn) {
              throw fail(403, 'native_config_readonly', 'Native client configuration is read-only in Swarm mode');
            }
            throw fail(404, 'not_found', `${name} not found`);
          }
          assertPatchOk(await activeSwarm.patch({
            scope: found.scope === 'project' && found.projectId ? 'project' : 'shared',
            ...(found.scope === 'project' && found.projectId ? { projectId: found.projectId } : {}),
            operationId: nextSwarmOpId(`${kind.directory}-delete-${name}`),
            changes: { [kind.directory]: { [name]: null } },
          }));
          return json(saved);
        }
        await entities.deleteEntity(kind, name, context);
        return json(saved);
      }));
    };
    markdownRoutes('agents', entities.AGENTS);
    markdownRoutes('commands', entities.COMMANDS);

    router.get('/api/config/mcp', route(async (ctx) => {
      const context = await roots(ctx);
      const nativeList = await entities.listMcp(context);
      const activeSwarm = swarmConfig;
      if (!activeSwarm) return json(nativeList);
      const projectId = await resolveSwarmProjectId(context.project, settings);
      const byName = new Map<string, Body>();
      const base = activeSwarm.getSnapshot().config;
      if (projectId && base.projects?.[projectId]?.mcp) {
        for (const [name, value] of Object.entries(base.projects[projectId]!.mcp!)) {
          if (isRecord(value)) byName.set(name, { ...maskSwarmMcpEntry(value), name, scope: 'project' });
        }
      }
      for (const [name, value] of Object.entries(base.mcp)) {
        if (!byName.has(name) && isRecord(value)) byName.set(name, { ...maskSwarmMcpEntry(value), name, scope: 'user' });
      }
      for (const entry of nativeList) {
        if (!byName.has(entry.name)) byName.set(entry.name, entry);
      }
      return json([...byName.values()]);
    }));
    router.get('/api/config/mcp/:name', route(async (ctx) => {
      const name = entities.entityName(ctx.params.name);
      const context = await roots(ctx);
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const projectId = await resolveSwarmProjectId(context.project, settings);
        const found = locateSwarmEntity(activeSwarm, 'mcp', name, projectId);
        if (found) return json({ ...maskSwarmMcpEntry(found.value), name, scope: found.scope });
      }
      return json(await entities.getMcp(name, context));
    }));
    router.post('/api/config/mcp/:name', route(async (ctx) => {
      const name = entities.entityName(ctx.params.name);
      const input = await body(ctx);
      const context = await roots(ctx);
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const reqScope = scopeOf(input.scope);
        const projectId = reqScope === 'project' ? await resolveSwarmProjectId(context.project, settings) : undefined;
        if (reqScope === 'project' && !projectId) throw fail(400, 'validation_error', 'directory is required for project scope');
        const existing = locateSwarmEntity(activeSwarm, 'mcp', name, projectId);
        if (existing && (reqScope === 'user' || existing.scope === 'project')) {
          throw fail(409, 'already_exists', `MCP server "${name}" already exists`);
        }
        const sanitized = await sanitizeMcpForSwarm(name, input, undefined, activeSwarm);
        assertPatchOk(await activeSwarm.patch({
          scope: reqScope === 'project' && projectId ? 'project' : 'shared',
          ...(reqScope === 'project' && projectId ? { projectId } : {}),
          operationId: nextSwarmOpId(`mcp-create-${name}`),
          changes: { mcp: { [name]: sanitized } },
        }));
        return json(saved);
      }
      await entities.saveMcp(name, input, context, 'create');
      return json(saved);
    }));
    router.patch('/api/config/mcp/:name', route(async (ctx) => {
      const name = entities.entityName(ctx.params.name);
      const input = await body(ctx);
      const context = await roots(ctx);
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const projectId = await resolveSwarmProjectId(context.project, settings);
        const found = locateSwarmEntity(activeSwarm, 'mcp', name, projectId);
        let existing = found?.value;
        if (!existing) {
          const nativeEntry = await entities.getMcp(name, context).catch(() => null);
          if (!nativeEntry) throw fail(404, 'not_found', `MCP server "${name}" not found`);
          const { name: _n, scope: _s, ...rest } = nativeEntry as Body;
          existing = rest;
        }
        const reqScope = input.scope === 'project' ? 'project' : input.scope === 'user' ? 'user' : found?.scope ?? 'user';
        const sanitized = await sanitizeMcpForSwarm(name, input, existing, activeSwarm);
        assertPatchOk(await activeSwarm.patch({
          scope: reqScope === 'project' && projectId ? 'project' : 'shared',
          ...(reqScope === 'project' && projectId ? { projectId } : {}),
          operationId: nextSwarmOpId(`mcp-update-${name}`),
          changes: { mcp: { [name]: sanitized } },
        }));
        return json(saved);
      }
      await entities.saveMcp(name, input, context, 'update');
      return json(saved);
    }));
    router.delete('/api/config/mcp/:name', route(async (ctx) => {
      const name = entities.entityName(ctx.params.name);
      const context = await roots(ctx);
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const projectId = await resolveSwarmProjectId(context.project, settings);
        const found = locateSwarmEntity(activeSwarm, 'mcp', name, projectId);
        if (!found) {
          const nativeEntry = await entities.getMcp(name, context).catch(() => null);
          if (nativeEntry) throw fail(403, 'native_config_readonly', 'Native client configuration is read-only in Swarm mode');
          throw fail(404, 'not_found', `MCP server "${name}" not found`);
        }
        assertPatchOk(await activeSwarm.patch({
          scope: found.scope === 'project' && found.projectId ? 'project' : 'shared',
          ...(found.scope === 'project' && found.projectId ? { projectId: found.projectId } : {}),
          operationId: nextSwarmOpId(`mcp-delete-${name}`),
          changes: { mcp: { [name]: null } },
        }));
        return json(saved);
      }
      await entities.deleteMcp(name, context);
      return json(saved);
    }));

    router.get('/api/config/skills', route(async (ctx) => {
      const context = await roots(ctx);
      const nativeSkills = await entities.listSkills(context, home);
      const activeSwarm = swarmConfig;
      if (!activeSwarm) return json({ skills: nativeSkills });
      const projectId = await resolveSwarmProjectId(context.project, settings);
      const byName = new Map<string, { name: string; description: string; scope: entities.Scope; path: string }>();
      const base = activeSwarm.getSnapshot().config;
      if (projectId && base.projects?.[projectId]?.skills) {
        for (const [name, value] of Object.entries(base.projects[projectId]!.skills!)) {
          if (!isRecord(value)) continue;
          byName.set(name, {
            name,
            description: text(value.description),
            scope: 'project',
            path: path.join(swarmSkillPrivateDir(activeSwarm, name, projectId), 'SKILL.md'),
          });
        }
      }
      for (const [name, value] of Object.entries(base.skills)) {
        if (byName.has(name) || !isRecord(value)) continue;
        byName.set(name, {
          name,
          description: text(value.description),
          scope: 'user',
          path: path.join(swarmSkillPrivateDir(activeSwarm, name), 'SKILL.md'),
        });
      }
      for (const entry of nativeSkills) {
        if (!byName.has(entry.name)) byName.set(entry.name, entry);
      }
      return json({ skills: [...byName.values()] });
    }));
    router.get('/api/config/skills/catalog', route(async () => json({ sources: (await settings.read()).skillCatalogs ?? [], itemsBySource: {} })));
    // Registered before `:name` so catalog actions are not read as skill names.
    const scanSkills = async (input: Body) => {
      const source = expandPath(required(input.source, 'source'));
      if (!(await fsp.stat(source).catch(() => null))?.isDirectory()) {
        throw fail(501, 'remote_skill_source_unavailable', 'Only local skill directories can be scanned by the gateway');
      }
      const found = await entities.listSkills({ user: source, project: null }, source);
      return { source, items: found.filter((skill) => skill.path.startsWith(`${source}${path.sep}`)) };
    };
    router.post('/api/config/skills/scan', route(async (ctx) => json({ ok: true, ...(await scanSkills(await body(ctx))) })));
    router.post('/api/config/skills/install', route(async (ctx) => {
      const input = await body(ctx);
      const { items } = await scanSkills(input);
      const context = await roots(ctx);
      const reqScope = scopeOf(input.scope);
      const selected = new Set(Array.isArray(input.names) ? input.names.map(text) : items.map((item) => item.name));
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const projectId = reqScope === 'project' ? await resolveSwarmProjectId(context.project, settings) : undefined;
        if (reqScope === 'project' && !projectId) throw fail(400, 'validation_error', 'directory is required for project scope');
        const installed: string[] = [];
        const skillChanges: Record<string, Record<string, unknown>> = {};
        for (const item of items.filter((entry) => selected.has(entry.name))) {
          const skillName = entities.entityName(item.name);
          if (locateSwarmEntity(activeSwarm, 'skills', skillName, projectId)) continue;
          const detail = await entities.getSkill(skillName, { user: path.dirname(path.dirname(path.dirname(item.path))), project: null }, home).catch(() => null);
          const rawSkill = await fsp.readFile(item.path, 'utf8');
          const supporting: Array<{ path: string; content: string }> = [];
          const srcDir = path.dirname(item.path);
          for (const rel of await listPrivateSkillFiles(srcDir)) {
            if (rel === 'SKILL.md') continue;
            const full = path.join(srcDir, rel);
            if ((await fsp.lstat(full)).isSymbolicLink()) continue;
            supporting.push({ path: rel, content: await fsp.readFile(full, 'utf8') });
          }
          const writtenFiles = await writeSwarmSkillSupportingFiles(activeSwarm, skillName, supporting, projectId);
          const cfgFields = detail?.config && isRecord(detail.config)
            ? detail.config
            : { name: skillName, description: item.description, instructions: rawSkill };
          skillChanges[skillName] = {
            ...cfgFields,
            name: skillName,
            ...(writtenFiles.length > 0 ? { supportingFiles: writtenFiles } : {}),
          };
          installed.push(skillName);
        }
        if (Object.keys(skillChanges).length > 0) {
          assertPatchOk(await activeSwarm.patch({
            scope: reqScope === 'project' && projectId ? 'project' : 'shared',
            ...(reqScope === 'project' && projectId ? { projectId } : {}),
            operationId: nextSwarmOpId('skills-install'),
            changes: { skills: skillChanges },
          }));
        }
        return json({ ok: true, installed });
      }
      const base = reqScope === 'project' && context.project ? entities.projectConfigDir(context.project) : context.user;
      const installed: string[] = [];
      for (const item of items.filter((entry) => selected.has(entry.name))) {
        const target = path.join(base, 'skills', entities.entityName(item.name));
        if (await fsp.stat(target).catch(() => null)) continue;
        await fsp.cp(path.dirname(item.path), target, { recursive: true, dereference: false, filter: async (file) => !(await fsp.lstat(file)).isSymbolicLink() });
        installed.push(item.name);
      }
      return json({ ok: true, installed });
    }));
    router.get('/api/config/skills/:name', route(async (ctx) => {
      const name = entities.entityName(ctx.params.name);
      const context = await roots(ctx);
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const projectId = await resolveSwarmProjectId(context.project, settings);
        const found = locateSwarmEntity(activeSwarm, 'skills', name, projectId);
        if (found) {
          const dir = swarmSkillPrivateDir(activeSwarm, name, found.projectId);
          const diskFiles = (await listPrivateSkillFiles(dir)).filter((f) => f !== 'SKILL.md');
          const declaredFiles = Array.isArray(found.value.supportingFiles)
            ? found.value.supportingFiles.filter((f): f is string => typeof f === 'string')
            : [];
          const mergedFiles = [...new Set([...diskFiles, ...declaredFiles])];
          return json(buildSwarmSkillDetail(activeSwarm, name, found.value, found.scope, mergedFiles, found.projectId));
        }
      }
      return json(await entities.getSkill(name, context, home));
    }));
    router.post('/api/config/skills/:name', route(async (ctx) => {
      const name = entities.entityName(ctx.params.name);
      const input = await body(ctx, 4 * 1024 * 1024);
      const context = await roots(ctx);
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const reqScope = scopeOf(input.scope);
        const projectId = reqScope === 'project' ? await resolveSwarmProjectId(context.project, settings) : undefined;
        if (reqScope === 'project' && !projectId) throw fail(400, 'validation_error', 'directory is required for project scope');
        const existing = locateSwarmEntity(activeSwarm, 'skills', name, projectId);
        if (existing && (reqScope === 'user' || existing.scope === 'project')) {
          throw fail(409, 'already_exists', `Skill "${name}" already exists`);
        }
        const { instructions, scope: _s, supportingFiles, name: _n, targetPath: _t, ...fields } = input;
        const writtenFiles = await writeSwarmSkillSupportingFiles(activeSwarm, name, supportingFiles, projectId);
        const stored: Body = {
          ...fields,
          name,
          instructions: typeof instructions === 'string' ? instructions : '',
          ...(writtenFiles.length > 0 ? { supportingFiles: writtenFiles } : {}),
        };
        assertPatchOk(await activeSwarm.patch({
          scope: reqScope === 'project' && projectId ? 'project' : 'shared',
          ...(reqScope === 'project' && projectId ? { projectId } : {}),
          operationId: nextSwarmOpId(`skill-create-${name}`),
          changes: { skills: { [name]: stored } },
        }));
        return json(saved);
      }
      await entities.saveSkill(name, input, context, home, 'create');
      return json(saved);
    }));
    router.patch('/api/config/skills/:name', route(async (ctx) => {
      const name = entities.entityName(ctx.params.name);
      const input = await body(ctx, 4 * 1024 * 1024);
      const context = await roots(ctx);
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const projectId = await resolveSwarmProjectId(context.project, settings);
        const found = locateSwarmEntity(activeSwarm, 'skills', name, projectId);
        let baseSkill: Body | null = found?.value ?? null;
        if (!baseSkill) {
          const nativeDetail = await entities.getSkill(name, context, home).catch(() => null);
          if (!nativeDetail) throw fail(404, 'not_found', `Skill "${name}" not found`);
          baseSkill = nativeDetail.config as Body;
        }
        const targetScope = input.scope === 'project' ? 'project' : input.scope === 'user' ? 'user' : found?.scope ?? 'user';
        const targetProjectId = targetScope === 'project' ? projectId : undefined;
        const { instructions, scope: _s, supportingFiles, name: _n, targetPath: _t, ...fields } = input;
        const writtenFiles = await writeSwarmSkillSupportingFiles(activeSwarm, name, supportingFiles, targetProjectId);
        const existingFiles = Array.isArray(baseSkill.supportingFiles)
          ? baseSkill.supportingFiles.filter((f): f is string => typeof f === 'string')
          : [];
        const allFiles = [...new Set([...existingFiles, ...writtenFiles])];
        const merged: Body = {
          ...baseSkill,
          ...fields,
          name,
          instructions: typeof instructions === 'string' ? instructions : typeof baseSkill.instructions === 'string' ? baseSkill.instructions : '',
          ...(allFiles.length > 0 ? { supportingFiles: allFiles } : {}),
        };
        assertPatchOk(await activeSwarm.patch({
          scope: targetScope === 'project' && targetProjectId ? 'project' : 'shared',
          ...(targetScope === 'project' && targetProjectId ? { projectId: targetProjectId } : {}),
          operationId: nextSwarmOpId(`skill-update-${name}`),
          changes: { skills: { [name]: merged } },
        }));
        return json(saved);
      }
      await entities.saveSkill(name, input, context, home, 'update');
      return json(saved);
    }));
    router.delete('/api/config/skills/:name', route(async (ctx) => {
      const name = entities.entityName(ctx.params.name);
      const context = await roots(ctx);
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const projectId = await resolveSwarmProjectId(context.project, settings);
        const found = locateSwarmEntity(activeSwarm, 'skills', name, projectId);
        if (!found) {
          const nativeDetail = await entities.getSkill(name, context, home).catch(() => null);
          if (nativeDetail) throw fail(403, 'native_config_readonly', 'Native client skill is read-only in Swarm mode');
          throw fail(404, 'not_found', `Skill "${name}" not found`);
        }
        assertPatchOk(await activeSwarm.patch({
          scope: found.scope === 'project' && found.projectId ? 'project' : 'shared',
          ...(found.scope === 'project' && found.projectId ? { projectId: found.projectId } : {}),
          operationId: nextSwarmOpId(`skill-delete-${name}`),
          changes: { skills: { [name]: null } },
        }));
        await fsp.rm(swarmSkillPrivateDir(activeSwarm, name, found.projectId), { recursive: true, force: true });
        return json(saved);
      }
      await entities.deleteSkill(name, context, home);
      return json(saved);
    }));
    const parseSkillFileParams = (ctx: RouteContext): { name: string; filePath: string } => {
      const match = /^\/api\/config\/skills\/([^/]+)\/files\/(.+)$/.exec(ctx.url.pathname);
      if (match) {
        return {
          name: entities.entityName(decodeURIComponent(match[1]!)),
          filePath: decodeURIComponent(match[2]!),
        };
      }
      return {
        name: entities.entityName(ctx.params.name),
        filePath: ctx.params.filePath!,
      };
    };
    const skillFilePath = async (ctx: RouteContext) => {
      const { name, filePath } = parseSkillFileParams(ctx);
      return entities.skillFile(name, filePath, await roots(ctx), home);
    };
    router.get('/api/config/skills/:name/files/:filePath(*)', route(async (ctx) => {
      const { name, filePath } = parseSkillFileParams(ctx);
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const context = await roots(ctx);
        const projectId = await resolveSwarmProjectId(context.project, settings);
        const found = locateSwarmEntity(activeSwarm, 'skills', name, projectId);
        if (found) {
          const file = await safePrivateSkillFile(swarmSkillPrivateDir(activeSwarm, name, found.projectId), filePath);
          return json({ path: filePath, content: await fsp.readFile(file, 'utf8') });
        }
      }
      return json({ path: filePath, content: await fsp.readFile(await skillFilePath(ctx), 'utf8') });
    }));
    router.put('/api/config/skills/:name/files/:filePath(*)', route(async (ctx) => {
      const input = await body(ctx, 4 * 1024 * 1024);
      const { name, filePath } = parseSkillFileParams(ctx);
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const context = await roots(ctx);
        const projectId = await resolveSwarmProjectId(context.project, settings);
        const found = locateSwarmEntity(activeSwarm, 'skills', name, projectId);
        if (!found) {
          const nativeDetail = await entities.getSkill(name, context, home).catch(() => null);
          if (nativeDetail) throw fail(403, 'native_config_readonly', 'Native client skill files are read-only in Swarm mode');
          throw fail(404, 'not_found', `Skill "${name}" not found`);
        }
        const file = await safePrivateSkillFile(swarmSkillPrivateDir(activeSwarm, name, found.projectId), filePath);
        await writeFileAtomic(file, String(input.content ?? ''), 0o600);
        const existingFiles = Array.isArray(found.value.supportingFiles)
          ? found.value.supportingFiles.filter((f): f is string => typeof f === 'string')
          : [];
        if (!existingFiles.includes(filePath)) {
          assertPatchOk(await activeSwarm.patch({
            scope: found.scope === 'project' && found.projectId ? 'project' : 'shared',
            ...(found.scope === 'project' && found.projectId ? { projectId: found.projectId } : {}),
            operationId: nextSwarmOpId(`skill-file-put-${name}`),
            changes: { skills: { [name]: { ...found.value, supportingFiles: [...existingFiles, filePath] } } },
          }));
        }
        return json(saved);
      }
      await writeFileAtomic(await skillFilePath(ctx), String(input.content ?? ''));
      return json(saved);
    }));
    router.delete('/api/config/skills/:name/files/:filePath(*)', route(async (ctx) => {
      const { name, filePath } = parseSkillFileParams(ctx);
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const context = await roots(ctx);
        const projectId = await resolveSwarmProjectId(context.project, settings);
        const found = locateSwarmEntity(activeSwarm, 'skills', name, projectId);
        if (!found) {
          const nativeDetail = await entities.getSkill(name, context, home).catch(() => null);
          if (nativeDetail) throw fail(403, 'native_config_readonly', 'Native client skill files are read-only in Swarm mode');
          throw fail(404, 'not_found', `Skill "${name}" not found`);
        }
        const file = await safePrivateSkillFile(swarmSkillPrivateDir(activeSwarm, name, found.projectId), filePath);
        await fsp.rm(file);
        const existingFiles = Array.isArray(found.value.supportingFiles)
          ? found.value.supportingFiles.filter((f): f is string => typeof f === 'string' && f !== filePath)
          : [];
        assertPatchOk(await activeSwarm.patch({
          scope: found.scope === 'project' && found.projectId ? 'project' : 'shared',
          ...(found.scope === 'project' && found.projectId ? { projectId: found.projectId } : {}),
          operationId: nextSwarmOpId(`skill-file-del-${name}`),
          changes: { skills: { [name]: { ...found.value, supportingFiles: existingFiles } } },
        }));
        return json(saved);
      }
      await fsp.rm(await skillFilePath(ctx));
      return json(saved);
    }));

    router.get('/api/config/themes', route(async () => {
      const directory = path.join(config.dataDir, 'themes');
      const themes: unknown[] = [];
      for (const name of await fsp.readdir(directory).catch(() => [] as string[])) {
        if (!name.endsWith('.json')) continue;
        try {
          const theme: unknown = JSON.parse(await fsp.readFile(path.join(directory, name), 'utf8'));
          if (isRecord(theme) && isRecord(theme.metadata) && isRecord(theme.colors)) themes.push(theme);
        } catch {
          // A broken theme file must not hide the others.
        }
      }
      return json({ themes });
    }));
    router.post('/api/config/reload', route(async () => {
      await runtime('/api/location/reload', { method: 'POST' });
      return json({ success: true, requiresReload: true, message: 'Configuration reloaded successfully. Refreshing interface…', reloadDelayMs: 800 });
    }));

    router.get('/api/version', route(() => json({ status: 'ok', yuriVersion: version, runtime: config.runtime, startedAt })));
    router.get('/api/opencode/health', route(async () => {
      const info = await runtimeInfo();
      return json({ healthy: info.reachable, version: info.version, executionAllowed: contract(info).executionAllowed, protocolCompatible: contract(info).protocolCompatible, contract: contract(info) }, info.reachable ? 200 : 503);
    }));
    router.get('/api/opencode/version', route(async () => {
      const info = await runtimeInfo();
      return json({ version: info.version, serveVersion: info.version, cliVersion: config.opencodePinnedVersion, contract: contract(info) }, info.reachable ? 200 : 503);
    }));
    router.get('/api/opencode/contract', route(async () => json(contract(await runtimeInfo()))));
    router.get('/api/opencode/compatibility', route(async () => {
      const info = await runtimeInfo();
      return json({ compatible: contract(info).protocolCompatible, ...contract(info) });
    }));
    router.get('/api/opencode/upgrade-status', route(async () => {
      const info = await runtimeInfo();
      return json({ currentVersion: info.version, latestVersion: null, updateAvailable: false, canUpgradeInApp: false, ownership: contract(info).ownership });
    }));
    router.post('/api/opencode/retry', route(async () => {
      if (deps.onRetryOpenCode) {
        const ready = await deps.onRetryOpenCode().catch(() => false);
        if (ready) return json({ success: true, scope: 'process-ready' });
      }
      if (!(await runtimeInfo()).reachable) return json({ success: false, code: 'opencode_not_ready', scope: 'process-ready', error: 'OpenCode is not ready' }, 503);
      return json({ success: true, scope: 'process-ready' });
    }));
    const upgradeNotManaged = () => json({
      success: false,
      error:
        config.opencodeMode === 'shared-service'
          ? 'OpenCode runs as an independent background service; run `opencode upgrade` to change its version.'
          : 'OpenCode is built into the gateway; upgrade Yuri to change its version.',
      errorCode: 'UPGRADE_NOT_MANAGED',
      ownership: config.opencodeMode === 'shared-service' ? 'shared-service' : 'bundled',
    }, 409);
    router.post('/api/opencode/upgrade', route(upgradeNotManaged));
    router.post('/api/opencode/install-required', route(upgradeNotManaged));

    router.get('/api/system/info', route(() => json({ yuriVersion: version, runtime: config.runtime, pid: process.pid, startedAt })));
    router.get('/api/system/free-port', route(async () => {
      const server = net.createServer();
      const port = await new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
      });
      await new Promise((resolve) => server.close(resolve));
      return json({ port });
    }));
    const shutdown = () => {
      if (!deps.onShutdown) throw fail(501, 'shutdown_unavailable', 'Shutdown is owned by the host process');
      setImmediate(() => void deps.onShutdown?.());
      return json({ ok: true });
    };
    router.post('/api/system/shutdown', route((ctx) => {
      if (!ctx.auth?.authenticated || ctx.auth.method === 'url-token') throw fail(401, 'authentication_required', 'Authentication required');
      return shutdown();
    }));
    router.post('/api/system/dev-shutdown', route((ctx) => {
      const origin = ctx.headers.get('origin');
      if (!config.devMode) throw fail(403, 'dev_shutdown_disabled', 'Dev shutdown is disabled');
      if (!origin || !URL.canParse(origin) || new URL(origin).host !== ctx.url.host) throw fail(403, 'invalid_origin', 'Invalid origin');
      return shutdown();
    }));
    router.post('/api/system/probe-url', route(async (ctx) => {
      const url = loopbackUrl((await body(ctx)).url);
      if (!url) return json({ ok: false, error: 'Invalid loopback URL' }, 400);
      try {
        const response = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(1500) });
        return json({ ok: response.status >= 200 && response.status < 600, status: response.status });
      } catch {
        return json({ ok: false, error: 'Probe failed' });
      }
    }));

    router.get('/api/zen/models', route(async () => {
      const response = await fetchImpl(httpUrl('https://opencode.ai/zen/v1/models'), { signal: AbortSignal.timeout(8000) }).catch(() => null);
      if (!response?.ok) throw fail(502, 'zen_models_unavailable', 'Failed to fetch zen models');
      const payload = (await response.json()) as { data?: unknown };
      const list = Array.isArray(payload?.data) ? payload.data.filter(isRecord) : [];
      return json({ models: list.filter((model) => typeof model.id === 'string' && model.id.endsWith('-free')).map((model) => ({ id: model.id, owned_by: model.owned_by })) });
    }));

    const agentsMd = path.join(userConfigDir, 'AGENTS.md');
    router.get('/api/behavior/agents-md', route(async () => {
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        const shared = activeSwarm.getSnapshot().config.preferences.agentsMd;
        if (typeof shared === 'string') return json({ content: shared, exists: true });
      }
      const content = await fsp.readFile(agentsMd, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      return json({ content: content ?? '', exists: content !== null });
    }));
    router.put('/api/behavior/agents-md', route(async (ctx) => {
      const content = (await body(ctx, 2 * 1024 * 1024)).content;
      if (typeof content !== 'string') throw fail(400, 'validation_error', 'content is required');
      if (Buffer.byteLength(content) > 1024 * 1024) throw fail(413, 'payload_too_large', 'Content exceeds maximum size');
      const activeSwarm = swarmConfig;
      if (activeSwarm) {
        assertPatchOk(await activeSwarm.patch({
          scope: 'shared',
          operationId: nextSwarmOpId('behavior-agents-md'),
          changes: { preferences: { agentsMd: content } },
        }));
        return json({ success: true });
      }
      await writeFileAtomic(agentsMd, content);
      return json({ success: true });
    }));
  };

  return { register, runtime, userConfigDir, setSwarmConfig, setRuntimeModels };
}
