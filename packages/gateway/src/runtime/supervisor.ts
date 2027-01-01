import fs from 'node:fs';
import path from 'node:path';
import { Context, Effect, Layer, Schedule, Stream, type Scope } from 'effect';
import { GatewayConfig } from '../core/config.ts';
import {
  GatewayHttpError,
  GatewayNotFoundError,
  GatewayValidationError,
  type GatewayError,
} from '../core/errors.ts';
import { CanonicalEventBus } from '../core/event-bus.ts';
import { readJsonBody, RouteTier, type GatewayRouter, type RouteContext } from '../core/router.ts';
import { SqliteManager } from '../core/sqlite.ts';
import type {
  AgentRuntimeDriver,
  OpenSessionSpec,
  RuntimeCapabilities,
  RuntimeDriverKind,
  RuntimeInstance,
  RuntimeInstanceScope,
  RuntimeProbeResult,
  RuntimeSessionHandle,
} from '../core/types.ts';
import { AcpRuntimeDriver, type AcpDriverOptions } from './drivers/acp.ts';
import type { BuiltinCatalog, BuiltinHistoryReader, TurnExecutor } from './drivers/builtin-engine.ts';
import { BUILTIN_INSTANCE_ID, OpenCodeBuiltinDriver, type BuiltinServerBootstrap } from './drivers/opencode-builtin.ts';
import { createLocalOpenCodeCatalog, createOpenCodeHistoryReader } from './drivers/opencode-local-state.ts';
import { OpenCodeRemoteDriver, remoteEndpoint } from './drivers/opencode-remote.ts';
import { bootManagedOpenCodeServer } from './drivers/opencode-managed.ts';
import { importBuiltinSessions, privateOpenCodeEnv } from './drivers/private-opencode.ts';
import {
  OpenCodeSharedServiceDriver,
  SHARED_SERVICE_INSTANCE_ID,
  type OpenCodeSharedServiceDriverOptions,
  type SharedServiceEndpointInfo,
} from './drivers/opencode-shared-service.ts';
import { addWildcardRoute, type ProviderTransportCapability } from './drivers/shared.ts';
import type { ProviderTransport } from '../domains/swarm/provider/index.ts';

export { BUILTIN_INSTANCE_ID, SHARED_SERVICE_INSTANCE_ID };

/** Drivers that can report running turns; `null` means unknown and blocks reclamation. */
export type TrackedRuntimeDriver = AgentRuntimeDriver & {
  readonly activeTurns?: (instance: RuntimeInstance) => Effect.Effect<number | null>;
  readonly providerTransportCapability?: (instance?: RuntimeInstance) => ProviderTransportCapability;
};

export interface RegisterInstanceInput {
  readonly id: string;
  readonly label?: string;
  readonly driverKind: RuntimeDriverKind;
  readonly scope: RuntimeInstanceScope;
  readonly idleTtlMs?: number;
  readonly version?: string;
}

export interface RuntimeSupervisorService {
  readonly registerDriver: (driver: TrackedRuntimeDriver) => Effect.Effect<void, GatewayError>;
  readonly registerInstance: (input: RegisterInstanceInput) => Effect.Effect<RuntimeInstance, GatewayError>;
  readonly unregisterInstance: (instanceId: string) => Effect.Effect<void, GatewayError>;
  readonly listInstances: () => Effect.Effect<ReadonlyArray<RuntimeInstance>>;
  readonly getInstance: (instanceId: string) => Effect.Effect<RuntimeInstance, GatewayError>;
  readonly resolveDriver: (instanceId: string) => Effect.Effect<TrackedRuntimeDriver, GatewayError>;
  readonly probeInstance: (instanceId: string) => Effect.Effect<RuntimeProbeResult, GatewayError>;
  readonly openSession: (
    instanceId: string,
    spec: OpenSessionSpec,
  ) => Effect.Effect<RuntimeSessionHandle, GatewayError, Scope.Scope>;
  readonly handleRuntimeRequest: (
    instanceId: string,
    request: Request,
    strippedPath: string,
  ) => Effect.Effect<Response, GatewayError>;
  /** Holds the instance against reclamation until the returned release is called. */
  readonly acquireLease: (instanceId: string) => Effect.Effect<() => void, GatewayError>;
  readonly reapIdleInstances: (now?: number) => Effect.Effect<ReadonlyArray<string>>;
  /** Re-initializes the built-in runtime or re-attaches the shared OpenCode service without stopping it. */
  readonly restartInstance: (instanceId: string) => Effect.Effect<RuntimeProbeResult, GatewayError>;
  readonly defaultInstanceId: () => string;
  readonly getDefaultEndpoint: () => SharedServiceEndpointInfo | null;
  readonly isDefaultConnected: () => boolean;
  readonly providerTransportCapability: (instanceId?: string) => Effect.Effect<ProviderTransportCapability, GatewayError>;
}

export class RuntimeSupervisor extends Context.Service<RuntimeSupervisor, RuntimeSupervisorService>()(
  '@yuriai/gateway/RuntimeSupervisor',
) {}

export interface RuntimeSupervisorOptions {
  readonly privateOpenCodeConfigDir?: string;
  readonly privatePluginOptions?: () => Parameters<typeof privateOpenCodeEnv>[2];
  readonly bootstrap?: BuiltinServerBootstrap;
  readonly bundleModule?: string;
  readonly turnExecutor?: TurnExecutor;
  readonly catalog?: BuiltinCatalog;
  readonly loadCatalog?: () => Promise<BuiltinCatalog> | BuiltinCatalog;
  readonly historyReader?: BuiltinHistoryReader;
  readonly sharedService?: Omit<OpenCodeSharedServiceDriverOptions, 'bus'>;
  readonly acp?: Omit<AcpDriverOptions, 'bus'>;
  readonly remoteFetch?: typeof fetch;
  readonly reapIntervalMs?: number;
  /** Optional Y6 Swarm ProviderTransport (e.g. `ProviderSlot.transport`) wired into all runtime drivers. */
  readonly providerTransport?: ProviderTransport;
}

const DEFAULT_IDLE_TTL_MS = 15 * 60_000;
const INSTANCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

interface Tenant {
  readonly instance: RuntimeInstance;
  leases: number;
  lastActive: number;
}

const invalid = (field: string, message: string) =>
  new GatewayValidationError({ code: 'INVALID_INSTANCE', field, message });

/** Releases the lease when a streaming body finishes, not when the response headers arrive. */
function holdUntilConsumed(response: Response, release: () => void): Response {
  if (!response.body) {
    release();
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason).catch(() => {});
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export const makeRuntimeSupervisorLive = (options: RuntimeSupervisorOptions = {}) =>
  Layer.effect(
    RuntimeSupervisor,
    Effect.gen(function* () {
      const config = yield* GatewayConfig;
      const bus = yield* CanonicalEventBus;
      const sqlite = yield* SqliteManager;
      const drivers = new Map<RuntimeDriverKind, TrackedRuntimeDriver>();
      const tenants = new Map<string, Tenant>();

      drivers.set(
        'opencode-remote',
        new OpenCodeRemoteDriver({ bus, fetch: options.remoteFetch, providerTransport: options.providerTransport }),
      );
      drivers.set(
        'acp',
        new AcpRuntimeDriver({
          ...options.acp,
          bus,
          providerTransport: options.acp?.providerTransport ?? options.providerTransport,
        }),
      );

      const shutdown = (tenant: Tenant) =>
        drivers.get(tenant.instance.driverKind)?.shutdown?.(tenant.instance) ?? Effect.void;

      yield* Effect.addFinalizer(() =>
        Effect.forEach([...tenants.values()], shutdown, { discard: true }).pipe(
          Effect.andThen(Effect.sync(() => tenants.clear())),
        ),
      );

      let builtinDriver: OpenCodeBuiltinDriver | null = null;
      let sharedServiceDriver: OpenCodeSharedServiceDriver | null = null;
      const defaultId =
        config.opencodeMode === 'shared-service' ? SHARED_SERVICE_INSTANCE_ID : BUILTIN_INSTANCE_ID;

      const readConfiguredOpenCodeBinary = (): string | undefined => {
        try {
          if (fs.existsSync(config.settingsPath)) {
            const raw = JSON.parse(fs.readFileSync(config.settingsPath, 'utf8')) as { opencodeBinary?: unknown };
            if (typeof raw?.opencodeBinary === 'string' && raw.opencodeBinary.trim()) {
              return raw.opencodeBinary.trim();
            }
          }
        } catch {
          // ignore unreadable settings file
        }
        return config.opencodeBinary;
      };

      if (config.opencodeMode === 'shared-service') {
        const shared = yield* OpenCodeSharedServiceDriver.make({
          bus,
          serviceFile: options.sharedService?.serviceFile ?? config.opencodeServiceFile,
          endpointUrl: options.sharedService?.endpointUrl ?? config.opencodeUrl,
          password: options.sharedService?.password ?? config.opencodePassword,
          command: options.sharedService?.command,
          resolveBinary: options.sharedService?.resolveBinary ?? readConfiguredOpenCodeBinary,
          version: options.sharedService?.version,
          discoverService: options.sharedService?.discoverService,
          ensureService: options.sharedService?.ensureService,
          fetch: options.sharedService?.fetch,
          bridgeEvents: options.sharedService?.bridgeEvents,
          probeTimeoutMs: options.sharedService?.probeTimeoutMs,
          reconnectBackoffMs: options.sharedService?.reconnectBackoffMs,
          providerTransport: options.sharedService?.providerTransport ?? options.providerTransport,
        });
        drivers.set('opencode-shared-service', shared);
        sharedServiceDriver = shared;
        tenants.set(SHARED_SERVICE_INSTANCE_ID, {
          instance: {
            id: SHARED_SERVICE_INSTANCE_ID,
            label: 'OpenCode',
            driverKind: 'opencode-shared-service',
            scope: {
              kind: 'local',
              directory: config.opencodeWorkspaceDir,
              ...(shared.currentEndpoint()?.url ? { endpointUrl: shared.currentEndpoint()!.url } : {}),
            },
            capabilities: shared.capabilities(),
            idleTtlMs: 0,
            createdAt: Date.now(),
          },
          leases: 0,
          lastActive: Date.now(),
        });
      } else if (config.opencodeBuiltinEnabled) {
        const dbPath = path.join(config.dataDir, 'opencode-builtin.sqlite');
        const db = yield* sqlite.open(dbPath).pipe(Effect.orDie);
        // The store holds provider credentials.
        for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
          if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
        }
        const configDir = options.privateOpenCodeConfigDir;
        const bootstrap: BuiltinServerBootstrap | undefined = options.bootstrap ?? (configDir ? (input) => Effect.gen(function* () {
          const server = yield* bootManagedOpenCodeServer({
            ...input, bus, instanceId: BUILTIN_INSTANCE_ID, binaryPath: readConfiguredOpenCodeBinary(),
            privateEnv: privateOpenCodeEnv(config.dataDir, configDir, options.privatePluginOptions?.()),
          });
          yield* Effect.promise(() => importBuiltinSessions(db, server));
          return server;
        }) : undefined);
        const useLocalOpenCodeState =
          config.runtime !== 'test' && !options.catalog && !options.loadCatalog && !bootstrap;
        const builtin = yield* OpenCodeBuiltinDriver.make({
          bus,
          db,
          version: config.opencodePinnedVersion,
          directory: config.opencodeWorkspaceDir,
          disableOpenCodeNativeAutomations: config.disableOpenCodeNativeAutomations,
          bootstrap,
          bundleModule: options.bundleModule,
          turnExecutor: options.turnExecutor,
          catalog: options.catalog,
          loadCatalog:
            options.loadCatalog ?? (useLocalOpenCodeState ? createLocalOpenCodeCatalog({ builtinDb: db }) : undefined),
          historyReader:
            options.historyReader ?? (config.runtime !== 'test' ? createOpenCodeHistoryReader() : undefined),
          providerTransport: options.providerTransport,
        });
        drivers.set('opencode-builtin', builtin);
        builtinDriver = builtin;
        tenants.set(BUILTIN_INSTANCE_ID, {
          instance: {
            id: BUILTIN_INSTANCE_ID,
            label: 'OpenCode',
            driverKind: 'opencode-builtin',
            scope: { kind: 'builtin', directory: config.opencodeWorkspaceDir },
            capabilities: builtin.capabilities(),
            idleTtlMs: 0,
            version: config.opencodePinnedVersion,
            createdAt: Date.now(),
          },
          leases: 0,
          lastActive: Date.now(),
        });
      }

      const tenant = (instanceId: string): Effect.Effect<Tenant, GatewayError> => {
        const found = tenants.get(instanceId);
        return found
          ? Effect.succeed(found)
          : Effect.fail(
              new GatewayNotFoundError({ resource: 'runtime-instance', message: `Unknown runtime instance: ${instanceId}` }),
            );
      };

      const withDriver = (instanceId: string) =>
        Effect.flatMap(tenant(instanceId), (entry) => {
          const driver = drivers.get(entry.instance.driverKind);
          return driver
            ? Effect.succeed({ entry, driver })
            : Effect.fail(invalid('driverKind', `No driver registered for ${entry.instance.driverKind}`));
        });

      const lease = (entry: Tenant) => {
        entry.leases += 1;
        entry.lastActive = Date.now();
        let released = false;
        return () => {
          if (released) return;
          released = true;
          entry.leases -= 1;
          entry.lastActive = Date.now();
        };
      };

      // Turn completion restarts the idle clock.
      const touchTenant = (event: { readonly instanceId: string }) => {
        if (tenants.size === 0) return;
        const entry = tenants.get(event.instanceId);
        if (entry) entry.lastActive = Date.now();
      };
      if (bus.onEvent) {
        const unsubscribe = bus.onEvent(touchTenant);
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      } else {
        yield* bus.subscribe().pipe(
          Stream.runForEach((event) => Effect.sync(() => touchTenant(event))),
          Effect.forkScoped,
        );
      }

      const service: RuntimeSupervisorService = {
        registerDriver: (driver) =>
          Effect.suspend(() => {
            if (drivers.has(driver.kind)) {
              return Effect.fail(
                new GatewayHttpError({ status: 409, code: 'DRIVER_EXISTS', message: `Driver already registered: ${driver.kind}` }),
              );
            }
            drivers.set(driver.kind, driver);
            return Effect.void;
          }),
        registerInstance: (input) =>
          Effect.suspend((): Effect.Effect<RuntimeInstance, GatewayError> => {
            if (typeof input.id !== 'string' || !INSTANCE_ID_PATTERN.test(input.id)) {
              return Effect.fail(invalid('id', 'Instance id is invalid'));
            }
            if (tenants.has(input.id) || input.id === BUILTIN_INSTANCE_ID || input.id === SHARED_SERVICE_INSTANCE_ID) {
              return Effect.fail(
                new GatewayHttpError({ status: 409, code: 'INSTANCE_EXISTS', message: 'Instance already exists' }),
              );
            }
            const driver = drivers.get(input.driverKind);
            if (!driver || input.driverKind === 'opencode-builtin' || input.driverKind === 'opencode-shared-service') {
              return Effect.fail(invalid('driverKind', 'Driver is not available for registration'));
            }
            const scope = input.scope;
            if (!scope || (scope.kind !== 'remote' && scope.kind !== 'subprocess')) {
              return Effect.fail(invalid('scope', 'Scope kind must be remote or subprocess'));
            }
            if (input.driverKind === 'opencode-remote' && scope.kind !== 'remote') {
              return Effect.fail(invalid('scope', 'Remote instances require a remote scope'));
            }
            if (Object.values(scope.headers ?? {}).some((value) => typeof value !== 'string' || /[\r\n]/.test(value))) {
              return Effect.fail(invalid('scope.headers', 'Headers must be single-line strings'));
            }
            const instance: RuntimeInstance = {
              id: input.id,
              label: input.label || input.id,
              driverKind: input.driverKind,
              scope,
              capabilities: driver.capabilities(),
              idleTtlMs: input.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
              version: input.version,
              createdAt: Date.now(),
            };
            if (scope.kind === 'remote') {
              const endpoint = remoteEndpoint(instance);
              if (!endpoint || endpoint.search || endpoint.hash) {
                return Effect.fail(invalid('scope.endpointUrl', 'Endpoint must be a plain http(s) URL without credentials'));
              }
            }
            tenants.set(instance.id, { instance, leases: 0, lastActive: Date.now() });
            return Effect.succeed(instance);
          }),
        unregisterInstance: (instanceId) =>
          Effect.gen(function* () {
            if (instanceId === BUILTIN_INSTANCE_ID || instanceId === SHARED_SERVICE_INSTANCE_ID) {
              return yield* Effect.fail(invalid('id', 'The default local instance cannot be removed'));
            }
            const entry = yield* tenant(instanceId);
            tenants.delete(instanceId);
            yield* shutdown(entry);
          }),
        listInstances: () => Effect.sync(() => [...tenants.values()].map((entry) => entry.instance)),
        getInstance: (instanceId) => Effect.map(tenant(instanceId), (entry) => entry.instance),
        resolveDriver: (instanceId) => Effect.map(withDriver(instanceId), ({ driver }) => driver),
        probeInstance: (instanceId) =>
          Effect.flatMap(withDriver(instanceId), ({ entry, driver }) => driver.probe(entry.instance)),
        openSession: (instanceId, spec) =>
          Effect.gen(function* () {
            const { entry, driver } = yield* withDriver(instanceId);
            yield* Effect.acquireRelease(
              Effect.sync(() => lease(entry)),
              (release) => Effect.sync(release),
            );
            return yield* driver.openSession(entry.instance, spec);
          }),
        handleRuntimeRequest: (instanceId, request, strippedPath) =>
          Effect.gen(function* () {
            const { entry, driver } = yield* withDriver(instanceId);
            const release = lease(entry);
            const response = yield* driver
              .handleRequest(entry.instance, request, strippedPath)
              .pipe(Effect.onError(() => Effect.sync(release)), Effect.onInterrupt(() => Effect.sync(release)));
            return holdUntilConsumed(response, release);
          }),
        acquireLease: (instanceId) => Effect.map(tenant(instanceId), lease),
        restartInstance: (instanceId) =>
          Effect.gen(function* () {
            const entry = yield* tenant(instanceId);
            if (entry.instance.driverKind === 'opencode-builtin' && builtinDriver) {
              yield* builtinDriver.restart();
              return yield* builtinDriver.probe(entry.instance);
            }
            if (entry.instance.driverKind === 'opencode-shared-service' && sharedServiceDriver) {
              yield* sharedServiceDriver.reconnect();
              return yield* sharedServiceDriver.probe(entry.instance);
            }
            return yield* Effect.fail(invalid('id', 'Only the local OpenCode instance can be restarted or reconnected'));
          }),
        defaultInstanceId: () => defaultId,
        getDefaultEndpoint: () => sharedServiceDriver?.currentEndpoint() ?? null,
        isDefaultConnected: () =>
          sharedServiceDriver ? sharedServiceDriver.isConnected() : builtinDriver !== null,
        providerTransportCapability: (instanceId) =>
          Effect.map(withDriver(instanceId ?? defaultId), ({ entry, driver }) =>
            driver.providerTransportCapability?.(entry.instance) ?? {
              supported: false,
              mode: 'unsupported',
              isolated: false,
              reason: 'driver_capability_unspecified',
            },
          ),
        reapIdleInstances: (now) =>
          Effect.gen(function* () {
            const reclaimed: string[] = [];
            for (const entry of [...tenants.values()]) {
              const { id, idleTtlMs, driverKind } = entry.instance;
              const expired = () => entry.leases === 0 && (now ?? Date.now()) - entry.lastActive >= idleTtlMs;
              if (
                driverKind === 'opencode-builtin' ||
                driverKind === 'opencode-shared-service' ||
                idleTtlMs <= 0 ||
                !expired()
              ) {
                continue;
              }
              const turns = yield* drivers.get(driverKind)?.activeTurns?.(entry.instance) ?? Effect.succeed(0);
              if (turns !== 0) {
                if (turns !== null) entry.lastActive = now ?? Date.now();
                continue;
              }
              // The check above may suspend, so confirm nothing claimed the instance meanwhile.
              if (tenants.get(id) !== entry || !expired()) continue;
              tenants.delete(id);
              yield* shutdown(entry);
              reclaimed.push(id);
            }
            return reclaimed;
          }),
      };

      const interval = options.reapIntervalMs ?? 60_000;
      if (interval > 0) {
        yield* service.reapIdleInstances().pipe(
          Effect.delay(interval),
          Effect.repeat(Schedule.forever),
          Effect.forkScoped,
        );
      }

      return service;
    }),
  );

export const RuntimeSupervisorLive = makeRuntimeSupervisorLive();

/** Instance credentials stay server-side. */
function describeInstance(instance: RuntimeInstance) {
  const { headers: _headers, ...scope } = instance.scope;
  return { ...instance, scope };
}

const readBody = (request: Request) =>
  Effect.tryPromise({
    try: () => readJsonBody<Record<string, unknown>>(request),
    catch: () => new GatewayValidationError({ code: 'INVALID_BODY', message: 'Request body must be valid JSON' }),
  });

const SESSION_PROMPT_PATH_RE = /^\/api\/session\/([^/]+)\/(?:prompt|command|shell)$/;

export function registerRuntimeRoutes(
  router: GatewayRouter,
  supervisor: RuntimeSupervisorService,
  options?: {
    readonly onSessionPromptAdmitted?: (sessionID: string, at: number) => void;
  },
): void {
  const tier = RouteTier.YURI_DOMAINS;

  router.get(
    '/api/instances',
    () => Effect.map(supervisor.listInstances(), (list) => Response.json({ instances: list.map(describeInstance) })),
    tier,
  );
  router.post(
    '/api/instances',
    (ctx) =>
      Effect.gen(function* () {
        const body = yield* readBody(ctx.request);
        const instance = yield* supervisor.registerInstance(body as unknown as RegisterInstanceInput);
        return Response.json({ instance: describeInstance(instance) }, { status: 201 });
      }),
    tier,
  );
  router.delete(
    '/api/instances/:instanceId',
    (ctx) =>
      Effect.map(supervisor.unregisterInstance(ctx.params.instanceId!), () => new Response(null, { status: 204 })),
    tier,
  );
  router.get(
    '/api/instances/:instanceId/probe',
    (ctx) => Effect.map(supervisor.probeInstance(ctx.params.instanceId!), (result) => Response.json(result)),
    tier,
  );
  router.get(
    '/api/instances/:instanceId/capabilities',
    (ctx) =>
      Effect.gen(function* () {
        const instanceId = ctx.params.instanceId!;
        const instance = yield* supervisor.getInstance(instanceId);
        const providerTransport = yield* supervisor.providerTransportCapability(instanceId);
        return Response.json({
          instanceId: instance.id,
          capabilities: instance.capabilities satisfies RuntimeCapabilities,
          providerTransport,
        });
      }),
    tier,
  );

  const extension = (ctx: RouteContext) =>
    Effect.gen(function* () {
      const instance = yield* supervisor.getInstance(ctx.params.instanceId!);
      if (!instance.capabilities.extensionPassThrough) {
        return yield* Effect.fail(
          new GatewayHttpError({
            status: 501,
            code: 'CAPABILITY_UNSUPPORTED',
            message: 'This runtime does not support extension pass-through',
          }),
        );
      }
      const strippedPath = ctx.url.pathname.slice(ctx.url.pathname.indexOf('/ext/') + '/ext'.length);
      // GUI code must go through the Yuri route, which owns the trust and revision rules.
      // Iteratively decode and normalize dot-segments so `/api/./plugin/gui` or `/api/x/../plugin/gui` cannot bypass.
      let decoded = strippedPath;
      for (let i = 0; i < 3; i += 1) {
        let next: string;
        try {
          next = decodeURIComponent(decoded);
        } catch {
          return yield* Effect.fail(
            new GatewayHttpError({ status: 400, code: 'INVALID_EXTENSION_PATH', message: 'Malformed extension path encoding' }),
          );
        }
        if (next === decoded) break;
        decoded = next;
      }
      // Fail closed if path remains multi-encoded past the decode bound.
      try {
        if (decodeURIComponent(decoded) !== decoded) {
          return yield* Effect.fail(
            new GatewayHttpError({ status: 400, code: 'INVALID_EXTENSION_PATH', message: 'Over-encoded extension path' }),
          );
        }
      } catch {
        return yield* Effect.fail(
          new GatewayHttpError({ status: 400, code: 'INVALID_EXTENSION_PATH', message: 'Malformed extension path encoding' }),
        );
      }
      const normalized = path.posix.normalize(decoded.startsWith('/') ? decoded : `/${decoded}`);
      if (/^\/+api\/+plugin\/+gui(?:\/.*)?$/i.test(normalized) || /^\/+api\/+plugin\/+gui(?:\/.*)?$/i.test(decoded)) {
        return yield* Effect.fail(
          new GatewayHttpError({ status: 403, code: 'GUI_PLUGIN_UNTRUSTED_SOURCE', message: 'Use /api/plugin/gui' }),
        );
      }
      return yield* supervisor.handleRuntimeRequest(instance.id, ctx.request, normalized);
    });
  addWildcardRoute(router, '*', '/api/instances/:instanceId/ext', extension, RouteTier.RUNTIME_EXTENSION);

  addWildcardRoute(
    router,
    '*',
    '/api',
    (ctx) =>
      supervisor.handleRuntimeRequest(supervisor.defaultInstanceId(), ctx.request, ctx.url.pathname).pipe(
        Effect.map((response) => {
          if (
            options?.onSessionPromptAdmitted &&
            ctx.request.method.toUpperCase() === 'POST' &&
            response.ok
          ) {
            const match = SESSION_PROMPT_PATH_RE.exec(ctx.url.pathname);
            if (match?.[1]) {
              try {
                const sessionID = decodeURIComponent(match[1]);
                if (sessionID) options.onSessionPromptAdmitted(sessionID, Date.now());
              } catch {
                // Ignore malformed percent-encoding.
              }
            }
          }
          return response;
        }),
      ),
    RouteTier.RUNTIME_FALLBACK,
  );
}
