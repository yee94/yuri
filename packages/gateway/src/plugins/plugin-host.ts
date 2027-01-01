import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { CanonicalEventBus } from '../core/event-bus.ts';
import {
  errorToHttpResponse,
  GatewayHttpError,
  GatewayValidationError,
  type GatewayError,
} from '../core/errors.ts';
import {
  readJsonBody,
  RouteTier,
  type GatewayRouter,
  type HttpMethod,
  type RouteContext,
  type RouteHandler,
} from '../core/router.ts';
import type {
  ChannelAdapter,
  GuiPluginDegradationLevel,
  RuntimeInstance,
  YuriPluginManifest,
} from '../core/types.ts';
import { RuntimeSupervisor, type TrackedRuntimeDriver } from '../runtime/supervisor.ts';
import type { ScriptCaller, ScriptTaskRef } from '../domains/scripts/contract.ts';
import type { SwarmConfigFeature } from '../domains/swarm/config/types.ts';
import { validPluginToolSegment } from './tool-name.ts';
import { isRecord } from '../core/values.ts';
import { localGuiResolver, localGuiWatches, readLocalGui } from './local-gui.ts';
import { defaultConfigLocations, yuriConfigFilePath, type ConfigLocations } from './config-files.ts';
import {
  ensureLocalOpenCodeMigration,
  ensureSwarmOpenCodeMigration,
  type OpenCodeMigrationResult,
} from './opencode-migration.ts';
import {
  CAPABLE_HEADER,
  preparePluginGuiRequest,
  projectPluginGuiResponse,
  REVISION_HEADER,
  RUNTIME_INSTANCE_HEADER,
} from './gui-response.ts';
import {
  createNpmInfo,
  createPluginConfigStore,
  encodePluginId,
  isExactSemver,
  isPathSpec,
  parseNpmSpec,
  readLocalPluginIcon,
  resolvePathSpec,
  type GetNpmInfo,
  type NpmLookupResult,
} from './plugin-config.ts';

export interface YuriPluginRoute {
  readonly method: HttpMethod;
  readonly pattern: string;
  readonly handler: RouteHandler;
}

export interface YuriToolContext {
  readonly signal: AbortSignal;
  readonly caller: ScriptCaller;
  readonly runId?: string;
  readonly task?: ScriptTaskRef | null;
  readonly surface: 'assistant' | 'script';
}

export type YuriPluginMethodPlacement = 'client' | 'runtime' | 'resource' | 'portable' | 'consumer';
export type YuriPluginMethodEffects = 'read' | 'idempotent' | 'external' | 'unknown';

export interface YuriPluginMethodDeclaration {
  readonly version?: string;
  readonly schemaDigest?: string;
  readonly placement?: YuriPluginMethodPlacement;
  readonly effects?: YuriPluginMethodEffects;
  readonly requiredGrants?: readonly string[];
  readonly sharedIdempotency?: boolean;
  readonly localOnly?: boolean;
}

export interface YuriAssistantTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly sensitive?: true;
  /** Optional Y5 distributed method declaration. Omitted legacy tools stay local-only. */
  readonly distributed?: YuriPluginMethodDeclaration;
  readonly execute: (input: Record<string, unknown>, ctx?: YuriToolContext) => Effect.Effect<unknown, GatewayError>;
}

export interface YuriPluginTool extends YuriAssistantTool {
  readonly pluginId: string;
  readonly version?: string;
}

export interface YuriPlugin {
  readonly manifest: YuriPluginManifest;
  /** The `Effect` module the plugin was built against; native plugins must use the host's instance. */
  readonly effect?: unknown;
  readonly gui?: { readonly code: string; readonly revision: string; readonly options?: Record<string, unknown> };
  readonly routes?: ReadonlyArray<YuriPluginRoute>;
  readonly tools?: ReadonlyArray<YuriAssistantTool>;
  readonly channels?: ReadonlyArray<ChannelAdapter>;
  readonly runtimeDrivers?: ReadonlyArray<TrackedRuntimeDriver>;
}

export interface YuriPluginHostService {
  readonly effect: typeof Effect;
  readonly register: (plugin: YuriPlugin) => Effect.Effect<void, GatewayError>;
  readonly unregister?: (pluginId: string) => boolean;
  readonly list: () => ReadonlyArray<YuriPluginManifest>;
  readonly tools: () => ReadonlyArray<YuriPluginTool>;
  readonly localTools?: () => ReadonlyArray<YuriPluginTool>;
  readonly getTool: (pluginId: string, name: string) => YuriPluginTool | undefined;
  readonly setToolsEnabled: (pluginId: string, enabled: boolean) => boolean;
  readonly unregisterTools: (pluginId: string) => boolean;
  readonly getGuiBundle?: (pluginId: string) => {
    readonly version: string;
    readonly code: string;
    readonly revision: string;
    readonly options: Readonly<Record<string, unknown>>;
  } | undefined;
  readonly setDistributedToolProvider?: (provider: (() => readonly YuriPluginTool[]) | null) => () => void;
  readonly onChange?: (listener: () => void) => () => void;
  readonly setSwarmConfig?: (config: SwarmConfigFeature | null) => void;
  readonly refreshConfig?: (reason?: string) => void;
  readonly ensureMigrated?: () => Promise<OpenCodeMigrationResult>;
  readonly getYuriConfigPath?: () => string | null;
  readonly channels: () => ReadonlyArray<ChannelAdapter>;
  /** Mounts the Yuri plugin routes, then every plugin route registered before or after this call. */
  readonly attach: (router: GatewayRouter) => void;
}

export class YuriPluginHost extends Context.Service<YuriPluginHost, YuriPluginHostService>()(
  '@yuriai/gateway/YuriPluginHost',
) {}

export interface YuriPluginHostOptions {
  readonly configLocations?: () => ConfigLocations;
  /** Optional Yuri-private workspace directory so plugin config writes target `yuri.jsonc` instead of native `opencode.jsonc`. */
  readonly yuriWorkspaceDir?: string;
  /** Alias for `yuriWorkspaceDir` matching Gateway wiring conventions. */
  readonly yuriConfigDir?: string;
  readonly onRuntimeConfigChange?: (config: SwarmConfigFeature | null) => void;
  /** Forbid writing to native `opencode.json(c)` files. */
  readonly isolateNative?: boolean;
  readonly getNpmInfo?: GetNpmInfo;
}

const ERROR_STATUS: Record<string, number> = {
  ENTRY_EXISTS: 409,
  FILE_EXISTS: 409,
  EEXIST: 409,
  NOT_FOUND: 404,
  ENOENT: 404,
  INVALID_FILENAME: 400,
  INVALID_SCOPE: 400,
  INVALID_SPEC: 400,
  INVALID_ID: 400,
  INVALID_TYPE: 400,
  INVALID_PLUGIN: 400,
  INVALID_SCHEMA: 400,
  INLINE_SECRET_FORBIDDEN: 400,
  NATIVE_CONFIG_READONLY: 403,
  EINVAL: 400,
};

const invalidPlugin = (code: string, message: string) => new GatewayValidationError({ code, message });

function degraded(level: GuiPluginDegradationLevel, pluginId: string, reason: string): Response {
  return Response.json(
    { degraded: true, level, pluginId, skillToolsAvailable: true, silent: true, reason },
    { headers: { 'cache-control': 'private, no-store' } },
  );
}

/** The bundle route is never cacheable, whatever the outcome. */
const uncacheable = (handler: RouteHandler): RouteHandler => (ctx) =>
  handler(ctx).pipe(
    Effect.catch((error) => Effect.succeed(errorToHttpResponse(error))),
    Effect.catchDefect((defect) => Effect.succeed(errorToHttpResponse(defect))),
    Effect.map((response) => {
      const headers = new Headers(response.headers);
      headers.set('cache-control', 'private, no-store');
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }),
  );

/** Runs plugin configuration work and maps its coded failures onto the legacy HTTP contract. */
const configRoute = (fallback: string, work: () => Promise<Response> | Response) =>
  Effect.promise(async () => {
    try {
      return await work();
    } catch (error) {
      const code = (error as { code?: string }).code ?? '';
      if (error instanceof SyntaxError) return Response.json({ error: 'Request body must be valid JSON' }, { status: 400 });
      const status = ERROR_STATUS[code];
      return Response.json({ error: status ? (error as Error).message : fallback }, { status: status ?? 500 });
    }
  });

const mutation = (message: string) =>
  Response.json({ success: true, requiresReload: false, application: 'watch', message, reloadFailed: false });

function resolveDirectory(ctx: RouteContext): { directory: string | null } | { error: string } {
  let header = ctx.headers.get('x-opencode-directory');
  if (header && ctx.headers.get('x-opencode-directory-encoding') === 'uri') {
    try {
      header = decodeURIComponent(header);
    } catch {
      // Keep the raw header.
    }
  }
  let error = '';
  for (const candidate of [header, ctx.query.get('directory')]) {
    if (!candidate) continue;
    const resolved = path.resolve(candidate === '~' ? os.homedir() : candidate.replace(/^~\//, `${os.homedir()}/`));
    try {
      if (fs.statSync(resolved).isDirectory()) return { directory: fs.realpathSync(resolved) };
      error = 'Specified path is not a directory';
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      error = code === 'ENOENT' ? 'Directory not found' : 'Failed to validate directory';
    }
  }
  return error ? { error } : { directory: null };
}

export const makeYuriPluginHostLive = (options: YuriPluginHostOptions = {}) =>
  Layer.effect(
    YuriPluginHost,
    Effect.gen(function* () {
      const supervisor = yield* RuntimeSupervisor;
      const bus = yield* CanonicalEventBus;
      const plugins = new Map<string, YuriPlugin>();
      const observedGuiRevisions = new Map<string, string>();
      const observeGuiRevision = (scopeKey: string, pluginId: string, response: Response) => {
        if (response.status !== 200) return response;
        const revision = response.headers.get(REVISION_HEADER);
        if (!revision) return response;
        const previous = observedGuiRevisions.get(scopeKey);
        if (previous === revision) return response;
        if (previous === undefined && observedGuiRevisions.size >= 256) {
          const oldest = observedGuiRevisions.keys().next().value;
          if (oldest !== undefined) observedGuiRevisions.delete(oldest);
        }
        observedGuiRevisions.set(scopeKey, revision);
        if (previous !== undefined) notifyGuiChanged(pluginId);
        return response;
      };
      const notifyGuiChanged = (pluginId: string) => {
        const event = {
          type: 'yuri:plugins-changed' as const,
          properties: { source: 'gui.revision', pluginId, occurredAt: Date.now() },
          persist: false,
        };
        if (bus.publishSync) bus.publishSync(event);
        else Effect.runFork(bus.publish(event));
      };
      const watches = localGuiWatches(notifyGuiChanged);
      yield* Effect.addFinalizer(() => Effect.sync(watches.close));
      const pluginTools = new Map<string, { enabled: boolean; tools: Map<string, YuriPluginTool> }>();
      let activeTools: readonly YuriPluginTool[] = [];
      let distributedToolProvider: (() => readonly YuriPluginTool[]) | null = null;
      const changeListeners = new Set<() => void>();
      const notifyHostChanged = () => {
        for (const listener of changeListeners) {
          try {
            listener();
          } catch {
            // Isolate listener errors.
          }
        }
      };
      const refreshTools = () => {
        activeTools = [...pluginTools.values()].filter(({ enabled }) => enabled).flatMap(({ tools }) => [...tools.values()]);
      };
      const combinedTools = (): readonly YuriPluginTool[] => {
        if (!distributedToolProvider) return activeTools;
        const remote = distributedToolProvider();
        if (!remote.length) return activeTools;
        const seen = new Set(activeTools.map((t) => `${t.pluginId}\0${t.name}`));
        return [...activeTools, ...remote.filter((t) => !seen.has(`${t.pluginId}\0${t.name}`))];
      };
      const routers: GatewayRouter[] = [];
      const baseLocations = options.configLocations ?? defaultConfigLocations;
      const yuriDir = options.yuriWorkspaceDir ?? options.yuriConfigDir;
      const resolvedLocations = (): ConfigLocations => {
        const loc = baseLocations();
        return {
          ...loc,
          ...(yuriDir && !loc.yuriWorkspaceDir ? { yuriWorkspaceDir: yuriDir } : {}),
          ...(options.isolateNative !== undefined && loc.isolateNative === undefined
            ? { isolateNative: options.isolateNative }
            : {}),
        };
      };
      let swarmConfig: SwarmConfigFeature | null = null;
      let unsubSwarmConfig: (() => void) | null = null;
      const store = createPluginConfigStore(resolvedLocations, { getSwarmConfig: () => swarmConfig });
      const getNpmInfo = options.getNpmInfo ?? createNpmInfo();

      const publishPluginsChanged = (source: string) => {
        const event = {
          type: 'yuri:plugins-changed' as const,
          properties: { source, occurredAt: Date.now() },
          persist: false,
        };
        if (bus.publishSync) bus.publishSync(event);
        else Effect.runFork(bus.publish(event));
      };

      const computePluginConfigDigest = (): string => {
        try {
          const entries = store.listEntries(null);
          return createHash('sha256')
            .update(JSON.stringify(entries.map((e) => [e.scope, e.spec, e.enabled, e.options ?? null])))
            .digest('hex');
        } catch {
          return '';
        }
      };

      const syncNativeToolStatesFromConfig = (): boolean => {
        if (pluginTools.size === 0) return false;
        let entries: ReturnType<typeof store.listEntries>;
        try {
          entries = store.listEntries(null);
        } catch {
          return false;
        }
        let changed = false;
        for (const [pluginId, group] of pluginTools) {
          const match = entries.find((item) => item.pluginKey === pluginId || item.spec === pluginId);
          if (!match) continue;
          const desiredEnabled = match.enabled !== false && match.options?.enabled !== false;
          if (group.enabled !== desiredEnabled) {
            group.enabled = desiredEnabled;
            changed = true;
          }
        }
        if (changed) refreshTools();
        return changed;
      };

      let lastPluginConfigDigest = '';
      if (yuriDir) {
        ensureLocalOpenCodeMigration(resolvedLocations(), yuriDir);
        lastPluginConfigDigest = computePluginConfigDigest();
      }

      const refreshConfig = (reason = 'config.changed', opts?: { readonly onlyIfChanged?: boolean }) => {
        const nextDigest = computePluginConfigDigest();
        options.onRuntimeConfigChange?.(swarmConfig);
        if (opts?.onlyIfChanged && nextDigest === lastPluginConfigDigest) return;
        lastPluginConfigDigest = nextDigest;
        syncNativeToolStatesFromConfig();
        notifyHostChanged();
        publishPluginsChanged(reason);
      };

      const setSwarmConfig = (next: SwarmConfigFeature | null) => {
        if (swarmConfig === next) return;
        unsubSwarmConfig?.();
        unsubSwarmConfig = null;
        swarmConfig = next;
        if (next) {
          unsubSwarmConfig = next.subscribe((event) => {
            if (
              event.changedSections.length === 0 ||
              event.changedSections.includes('plugins') ||
              event.changedPlugins.length > 0
            ) {
              refreshConfig('swarm.config', { onlyIfChanged: true });
            }
          });
        }
        refreshConfig(next ? 'swarm.attached' : 'swarm.detached', { onlyIfChanged: true });
      };

      const ensureMigrated = async (): Promise<OpenCodeMigrationResult> => {
        const loc = resolvedLocations();
        if (swarmConfig) {
          const res = await ensureSwarmOpenCodeMigration(swarmConfig, loc, {
            ...(yuriDir ? { localYuriConfigDir: yuriDir } : {}),
          });
          if (res.migrated) refreshConfig('migration.swarm', { onlyIfChanged: true });
          return res;
        }
        if (!yuriDir) {
          return { status: 'already_completed', migrated: false, sourceFiles: [], strippedSecretFields: [] };
        }
        const res = ensureLocalOpenCodeMigration(loc, yuriDir);
        if (res.migrated) refreshConfig('migration.local', { onlyIfChanged: true });
        return res;
      };

      let localConfigWatcher: fs.FSWatcher | null = null;
      if (yuriDir) {
        const resolvedYuriDir = path.resolve(yuriDir);
        try {
          fs.mkdirSync(resolvedYuriDir, { recursive: true, mode: 0o700 });
          localConfigWatcher = fs.watch(resolvedYuriDir, { persistent: false }, (_event, fileName) => {
            if (!fileName || fileName === 'yuri.jsonc') {
              if (swarmConfig) options.onRuntimeConfigChange?.(swarmConfig);
              else refreshConfig('config.file', { onlyIfChanged: true });
            }
          });
          localConfigWatcher.on('error', () => {
            localConfigWatcher?.close();
            localConfigWatcher = null;
          });
        } catch {
          // Watching is best-effort; reads always query disk directly.
        }
      }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unsubSwarmConfig?.();
          unsubSwarmConfig = null;
          localConfigWatcher?.close();
          localConfigWatcher = null;
        }),
      );

      const mount = (router: GatewayRouter, plugin: YuriPlugin) => {
        for (const route of plugin.routes ?? []) {
          router.add(route.method, route.pattern, route.handler, RouteTier.YURI_PLUGINS);
        }
      };

      const register = (plugin: YuriPlugin): Effect.Effect<void, GatewayError> =>
        Effect.gen(function* () {
          const { manifest } = plugin;
          if (!manifest?.id || plugins.has(manifest.id)) {
            return yield* Effect.fail(invalidPlugin('PLUGIN_ID_INVALID', 'Plugin id is missing or already registered'));
          }
          const contributes = plugin.routes || plugin.tools || plugin.channels || plugin.runtimeDrivers;
          if (manifest.kind === 'opencode-compat' && contributes) {
            return yield* Effect.fail(
              invalidPlugin('PLUGIN_CONTRIBUTION_REJECTED', 'OpenCode plugins cannot contribute to the Yuri host'),
            );
          }
          if (manifest.kind === 'yuri-native' && plugin.effect !== Effect) {
            return yield* Effect.fail(
              invalidPlugin('EFFECT_INSTANCE_MISMATCH', 'Yuri plugins must share the host effect instance'),
            );
          }
          if (plugin.routes?.some((route) => !route.pattern.startsWith('/api/'))) {
            return yield* Effect.fail(invalidPlugin('PLUGIN_ROUTE_INVALID', 'Plugin routes must be under /api/'));
          }
          if (plugin.runtimeDrivers?.some((driver) => !driver.kind.startsWith('plugin:'))) {
            return yield* Effect.fail(invalidPlugin('PLUGIN_DRIVER_INVALID', 'Plugin driver kinds must use plugin:'));
          }
          const tools = new Map<string, YuriPluginTool>();
          for (const tool of plugin.tools ?? []) {
            if (!validPluginToolSegment(manifest.id) || !validPluginToolSegment(tool.name)) {
              return yield* Effect.fail(invalidPlugin('PLUGIN_TOOL_NAME_INVALID', 'Invalid plugin tool namespace'));
            }
            if (tools.has(tool.name)) {
              return yield* Effect.fail(invalidPlugin('PLUGIN_TOOL_DUPLICATE', `Duplicate tool "${tool.name}" in plugin "${manifest.id}"`));
            }
            tools.set(tool.name, {
              ...tool,
              pluginId: manifest.id,
              version: tool.distributed?.version ?? manifest.version,
              execute: (input, ctx) => tool.execute(input, ctx),
            });
          }
          for (const driver of plugin.runtimeDrivers ?? []) yield* supervisor.registerDriver(driver);
          plugins.set(manifest.id, plugin);
          if (tools.size) {
            pluginTools.set(manifest.id, { enabled: true, tools });
            refreshTools();
          }
          for (const router of routers) mount(router, plugin);
          notifyHostChanged();
        });

      const nativeInventoryEntry = (plugin: YuriPlugin) => ({
        id: plugin.manifest.id,
        version: plugin.manifest.version,
        source: { type: 'builtin' as const },
        features: { server: true, gui: Boolean(plugin.gui) },
        state: { status: 'active' as const },
      });

      const list = (ctx: RouteContext): Effect.Effect<Response, GatewayError> =>
        Effect.gen(function* () {
          const instance: RuntimeInstance = yield* supervisor.getInstance(
            ctx.headers.get(RUNTIME_INSTANCE_HEADER) || supervisor.defaultInstanceId(),
          );
          const prepared = preparePluginGuiRequest(ctx.headers);
          const upstream = yield* supervisor.handleRuntimeRequest(
            instance.id,
            new Request(ctx.url, { headers: prepared.headers, signal: ctx.request.signal }),
            ctx.url.pathname,
          );
          const nativeEntries = [...plugins.values()].map(nativeInventoryEntry);
          if (upstream.status === 404 || upstream.status === 501) {
            yield* Effect.promise(async () => upstream.body?.cancel());
            return Response.json({
              location: { directory: ctx.query.get('location[directory]') ?? '' },
              data: nativeEntries,
            });
          }
          const local = instance.scope.kind !== 'remote' && instance.capabilities.guiPlugins
            && (instance.driverKind === 'opencode-builtin' || instance.driverKind === 'opencode-shared-service');
          if (upstream.status !== 200 || (!local && nativeEntries.length === 0)) {
            return upstream;
          }
          const headers = new Headers(upstream.headers);
          for (const name of ['etag', 'last-modified', 'content-length', 'content-encoding', 'transfer-encoding']) {
            headers.delete(name);
          }
          const rawBytes = yield* Effect.promise(async () => new Uint8Array(await upstream.arrayBuffer()));
          if (!/^application\/(?:json|[^;]+\+json)(?:\s*;|$)/i.test(headers.get('content-type') || '')) {
            return new Response(rawBytes, { status: upstream.status, statusText: upstream.statusText, headers });
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(new TextDecoder().decode(rawBytes));
          } catch {
            return new Response(rawBytes, { status: upstream.status, statusText: upstream.statusText, headers });
          }
          const mergeEntries = async (rows: ReadonlyArray<unknown>) => {
            const resolve = local && localGuiResolver(store);
            const files = new Map<string, string>();
            const inventory = resolve ? await Promise.all(rows.map(async row => {
              const gui = await resolve(row);
              if (!gui || !isRecord(row) || typeof row.id !== 'string' || !isRecord(row.features)) return row;
              if (gui.local) files.set(row.id, gui.file);
              return { ...row, features: { ...row.features, gui: true } };
            })) : rows;
            if (local) watches.sync(files);
            const seen = new Set<string>();
            for (const row of rows) {
              if (row && typeof row === 'object' && !Array.isArray(row)) {
                const id = (row as { id?: unknown }).id;
                if (typeof id === 'string' && id) seen.add(id);
              }
            }
            return [...inventory, ...nativeEntries.filter((entry) => !seen.has(entry.id))];
          };
          if (Array.isArray(parsed)) {
            return Response.json(yield* Effect.promise(() => mergeEntries(parsed)), { status: upstream.status, headers });
          }
          if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { data?: unknown }).data)) {
            const envelope = parsed as Record<string, unknown> & { data: unknown[] };
            return Response.json(
              { ...envelope, data: yield* Effect.promise(() => mergeEntries(envelope.data)) },
              { status: upstream.status, headers },
            );
          }
          return new Response(rawBytes, { status: upstream.status, statusText: upstream.statusText, headers });
        });

      const gui = (ctx: RouteContext): Effect.Effect<Response, GatewayError> =>
        Effect.gen(function* () {
          const ids = ctx.query.getAll('id');
          const pluginId = ids[0];
          if (ids.length !== 1 || !pluginId) {
            return yield* Effect.fail(
              new GatewayValidationError({ code: 'GUI_PLUGIN_INVALID_ID', field: 'id', message: 'Exactly one id is required' }),
            );
          }
          const clientCapable = ctx.headers.get(CAPABLE_HEADER) !== '0';
          const prepared = preparePluginGuiRequest(ctx.headers);
          const native = plugins.get(pluginId);

          if (native?.manifest.kind === 'yuri-native') {
            if (!clientCapable) return degraded('L1_SILENT_DEGRADED', pluginId, 'client-not-gui-capable');
            if (!native.gui) return degraded('L2_YURI_NATIVE', pluginId, 'no-gui-bundle');
            const bundle = { ...native.gui, options: native.gui.options ?? {} };
            const projected = yield* Effect.promise(() =>
              projectPluginGuiResponse(
                Response.json({ location: { directory: ctx.query.get('location[directory]') ?? '' }, data: bundle }),
                prepared.revision,
              ),
            );
            return observeGuiRevision(`yuri-native\0${pluginId}`, pluginId, projected);
          }
          if (!clientCapable) return degraded('L1_SILENT_DEGRADED', pluginId, 'client-not-gui-capable');

          const instance: RuntimeInstance = yield* supervisor.getInstance(
            ctx.headers.get(RUNTIME_INSTANCE_HEADER) || supervisor.defaultInstanceId(),
          );
          const untrusted = new GatewayHttpError({
            status: 403,
            code: 'GUI_PLUGIN_UNTRUSTED_SOURCE',
            message: 'Native GUI source is not locally managed',
          });
          if (instance.scope.kind === 'remote') return yield* Effect.fail(untrusted);
          if (!instance.capabilities.guiPlugins) {
            return degraded('L1_SILENT_DEGRADED', pluginId, 'runtime-without-gui-plugins');
          }
          if (instance.driverKind !== 'opencode-builtin' && instance.driverKind !== 'opencode-shared-service') {
            return yield* Effect.fail(untrusted);
          }
          const probe = yield* supervisor.probeInstance(instance.id);
          if (!probe.ready) {
            return yield* Effect.fail(
              new GatewayHttpError({ status: 503, code: 'GUI_PLUGIN_UNAVAILABLE', message: 'Local GUI service is unavailable' }),
            );
          }
          const resolve = localGuiResolver(store);
          if (resolve) {
            const inventory = yield* supervisor.handleRuntimeRequest(
              instance.id, new Request(new URL('/api/plugin', ctx.url), { signal: ctx.request.signal }), '/api/plugin',
            );
            const bundle = yield* Effect.promise(async () => {
              if (inventory.status !== 200) {
                await inventory.body?.cancel();
                return;
              }
              const result: unknown = await inventory.json().catch(() => null);
              const rows = isRecord(result) ? result.data : result;
              if (!Array.isArray(rows)) return;
              const entry = await resolve(rows.find(row => isRecord(row) && row.id === pluginId));
              if (entry) return readLocalGui(entry).catch(() => undefined);
            });
            if (bundle) {
              return yield* Effect.promise(() => projectPluginGuiResponse(Response.json({
                location: { directory: ctx.query.get('location[directory]') ?? '' }, data: bundle,
              }), prepared.revision));
            }
          }
          const upstream = yield* supervisor.handleRuntimeRequest(
            instance.id,
            new Request(ctx.url, { headers: prepared.headers, signal: ctx.request.signal }),
            ctx.url.pathname,
          );
          if ([404, 501, 503].includes(upstream.status)) {
            yield* Effect.promise(async () => upstream.body?.cancel());
            return degraded('L1_SILENT_DEGRADED', pluginId, 'gui_bundle_unavailable');
          }
          const projected = yield* Effect.promise(() => projectPluginGuiResponse(upstream, prepared.revision));
          return observeGuiRevision(`${instance.id}\0${pluginId}`, pluginId, projected);
        });

      const listRegistry = async (ctx: RouteContext): Promise<Response> => {
        const resolved = resolveDirectory(ctx);
        if ('error' in resolved) return Response.json({ error: resolved.error }, { status: 400 });
        const { directory } = resolved;
        const specs = [
          ...new Set(
            (ctx.query.get('specs') ?? '')
              .split(',')
              .map((spec) => {
                try {
                  return decodeURIComponent(spec);
                } catch {
                  return spec;
                }
              })
              .filter(Boolean),
          ),
        ];
        if (specs.length > 100) return Response.json({ error: 'too many specs' }, { status: 400 });

        const lookups = new Map<string, Promise<NpmLookupResult>>();
        const results = await Promise.all(
          specs.map(async (spec) => {
            if (isPathSpec(spec)) {
              const absolutePath = resolvePathSpec(spec, os.homedir(), directory ?? os.homedir());
              if (!fs.existsSync(absolutePath)) return { kind: 'path-missing', spec, absolutePath };
              try {
                fs.accessSync(absolutePath, fs.constants.R_OK);
              } catch {
                return { kind: 'path-unreadable', spec, absolutePath };
              }
              const icon = await readLocalPluginIcon(absolutePath);
              return { kind: 'path-ok', spec, absolutePath, ...(icon ? { icon } : {}) };
            }
            const parsed = parseNpmSpec(spec);
            if (!('name' in parsed)) return { kind: 'npm-malformed', spec, error: 'Spec syntax is malformed' };
            const { name, version: currentVersion } = parsed;
            let lookup = lookups.get(name);
            if (!lookup) {
              lookup = getNpmInfo(name, { forceRefresh: ctx.query.get('refresh') === 'true', cwd: directory ?? undefined });
              lookups.set(name, lookup);
            }
            const info = await lookup;
            if (!info.ok) {
              if (info.status === 404) return { kind: 'npm-missing-package', spec, name, error: info.error };
              return {
                kind: 'npm-network',
                spec,
                error: info.status === 'network' ? info.error : `Registry returned ${info.status}`,
              };
            }
            const exact = currentVersion !== null && isExactSemver(currentVersion);
            const release = {
              spec,
              name,
              currentVersion,
              latestVersion: info.latest,
              versions: info.versions,
              ...(info.icon ? { icon: info.icon } : {}),
            };
            if (exact && !info.versions.includes(currentVersion)) return { kind: 'npm-missing-version', ...release };
            return {
              kind: 'npm-ok',
              ...release,
              hasUpdate: exact && currentVersion !== info.latest,
              ...(ctx.query.get('details') === 'true'
                ? { description: info.description ?? '', readme: info.readme ?? '' }
                : {}),
            };
          }),
        );
        return Response.json({ results });
      };

      const attach = (router: GatewayRouter) => {
        const tier = RouteTier.YURI_PLUGINS;
        router.get('/api/plugin', uncacheable(list), tier);
        router.get('/api/plugin/gui', uncacheable(gui), tier);

        const scoped = (
          method: HttpMethod,
          pattern: string,
          fallback: string,
          work: (ctx: RouteContext, directory: string | null) => Promise<Response> | Response,
        ) =>
          router.add(
            method,
            pattern,
            (ctx) =>
              configRoute(fallback, () => {
                const resolved = resolveDirectory(ctx);
                if ('error' in resolved) return Response.json({ error: resolved.error }, { status: 400 });
                return work(ctx, resolved.directory);
              }),
            tier,
          );
        const idOf = (ctx: RouteContext) => ctx.params.id ?? ctx.query.get('id') ?? '';
        const body = (ctx: RouteContext) => readJsonBody<Record<string, unknown>>(ctx.request);

        scoped('GET', '/api/config/plugins', 'Failed to list plugins', async (_ctx, directory) => {
          if (yuriDir && swarmConfig) {
            await ensureMigrated();
          }
          return Response.json({ entries: store.listEntries(directory), files: store.listFiles(directory) });
        });
        router.put(
          '/api/config/plugins',
          (ctx) =>
            configRoute('Failed to save plugin configuration', async () => {
              await store.ensureUserEntries((await body(ctx)).specs);
              refreshConfig('plugins.ensure');
              return new Response(null, { status: 204 });
            }),
          tier,
        );
        router.get(
          '/api/config/plugins/registry',
          (ctx) => configRoute('Failed to query npm registry', () => listRegistry(ctx)),
          tier,
        );

        scoped('POST', '/api/config/plugins/entry', 'Failed to create plugin entry', async (ctx, directory) => {
          await store.createEntry(await body(ctx), directory);
          refreshConfig('plugins.create');
          return mutation('Plugin entry created.');
        });
        scoped('POST', '/api/config/plugins/file', 'Failed to create plugin file', async (ctx, directory) => {
          const input = await body(ctx);
          store.writeFile(input, directory);
          refreshConfig('plugins.file');
          return mutation('Plugin file created.');
        });

        for (const suffix of ['', '/:id']) {
          const entry = `/api/config/plugins/entry${suffix}`;
          const file = `/api/config/plugins/file${suffix}`;
          scoped('GET', entry, 'Failed to get plugin entry', (ctx, directory) =>
            Response.json(store.getEntry(idOf(ctx), directory)),
          );
          for (const method of ['PUT', 'PATCH'] as const) {
            scoped(method, entry, 'Failed to update plugin entry', async (ctx, directory) => {
              const input = await body(ctx);
              await store.updateEntry(
                idOf(ctx),
                {
                  spec: input.spec,
                  options: input.options,
                  ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
                },
                directory,
              );
              refreshConfig('plugins.update');
              return mutation('Plugin entry updated.');
            });
          }
          scoped('DELETE', entry, 'Failed to delete plugin entry', async (ctx, directory) => {
            await store.deleteEntry(idOf(ctx), directory);
            refreshConfig('plugins.delete');
            return mutation('Plugin entry deleted.');
          });
          scoped('GET', file, 'Failed to read plugin file', (ctx, directory) =>
            Response.json(store.readFile(idOf(ctx), directory)),
          );
          scoped('PUT', file, 'Failed to update plugin file', async (ctx, directory) => {
            const existing = store.readFile(idOf(ctx) || encodePluginId('file', ''), directory);
            const input = await body(ctx);
            store.writeFile({ ...existing, content: input.content }, directory, true);
            refreshConfig('plugins.file');
            return mutation('Plugin file updated.');
          });
          scoped('DELETE', file, 'Failed to delete plugin file', (ctx, directory) => {
            store.deleteFile(idOf(ctx), directory);
            refreshConfig('plugins.file');
            return mutation('Plugin file deleted.');
          });
        }

        routers.push(router);
        for (const plugin of plugins.values()) mount(router, plugin);
      };

      return {
        effect: Effect,
        register,
        unregister: (pluginId) => {
          const hadPlugin = plugins.delete(pluginId);
          const hadTools = pluginTools.delete(pluginId);
          if (hadTools) refreshTools();
          if (hadPlugin || hadTools) notifyHostChanged();
          return hadPlugin || hadTools;
        },
        list: () => [...plugins.values()].map((plugin) => plugin.manifest),
        tools: combinedTools,
        localTools: () => activeTools,
        getTool: (pluginId, name) => {
          const group = pluginTools.get(pluginId);
          const local = group?.enabled ? group.tools.get(name) : undefined;
          if (local) return local;
          if (!distributedToolProvider) return undefined;
          return distributedToolProvider().find((tool) => tool.pluginId === pluginId && tool.name === name);
        },
        setToolsEnabled: (pluginId, enabled) => {
          const group = pluginTools.get(pluginId);
          if (!group) return false;
          if (group.enabled !== enabled) {
            group.enabled = enabled;
            refreshTools();
            notifyHostChanged();
          }
          return true;
        },
        unregisterTools: (pluginId) => {
          if (!pluginTools.delete(pluginId)) return false;
          const plugin = plugins.get(pluginId);
          if (plugin && !plugin.routes?.length && !plugin.channels?.length && !plugin.runtimeDrivers?.length) plugins.delete(pluginId);
          refreshTools();
          notifyHostChanged();
          return true;
        },
        getGuiBundle: (pluginId) => {
          const plugin = plugins.get(pluginId);
          if (!plugin?.gui) return undefined;
          return {
            version: plugin.manifest.version,
            code: plugin.gui.code,
            revision: plugin.gui.revision,
            options: plugin.gui.options ?? {},
          };
        },
        setDistributedToolProvider: (provider) => {
          distributedToolProvider = provider;
          return () => {
            if (distributedToolProvider === provider) distributedToolProvider = null;
          };
        },
        onChange: (listener) => {
          changeListeners.add(listener);
          return () => {
            changeListeners.delete(listener);
          };
        },
        setSwarmConfig,
        refreshConfig: (reason) => refreshConfig(reason),
        ensureMigrated,
        getYuriConfigPath: () => {
          if (swarmConfig) return swarmConfig.configPath;
          return yuriDir ? yuriConfigFilePath(yuriDir) : null;
        },
        channels: () => [...plugins.values()].flatMap((plugin) => plugin.channels ?? []),
        attach,
      };
    }),
  );

export const YuriPluginHostLive = makeYuriPluginHostLive();
