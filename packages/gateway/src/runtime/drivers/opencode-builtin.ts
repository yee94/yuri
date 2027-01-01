import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Effect, Exit, Scope, Semaphore } from 'effect';
import type { CanonicalEventBusService } from '../../core/event-bus.ts';
import type { GatewayError } from '../../core/errors.ts';
import type { SqliteDb } from '../../core/sqlite.ts';
import type { AgentRuntimeDriver, RuntimeCapabilities, RuntimeInstance } from '../../core/types.ts';
import type { ProviderTransport } from '../../domains/swarm/provider/index.ts';
import { createBuiltinEngine, type BuiltinCatalog, type BuiltinHistoryReader, type TurnExecutor } from './builtin-engine.ts';
import { openCodeSessionHandle, runtimeError, type ProviderTransportCapability } from './shared.ts';

export const BUILTIN_INSTANCE_ID = 'opencode:builtin';

export const OPENCODE_BUILTIN_CAPABILITIES: RuntimeCapabilities = Object.freeze({
  sessions: true,
  streaming: true,
  fork: true,
  rewind: true,
  midTurnSteer: true,
  subagents: true,
  structuredQuestions: true,
  approvals: true,
  nativeTools: true,
  guiPlugins: true,
  pty: true,
  builtinInProcess: true,
  extensionPassThrough: true,
});

/** Portless web handler of an in-process or locally managed OpenCode server. */
export interface BuiltinServerHandler {
  readonly providerTransportCapability?: () => ProviderTransportCapability;
  readonly fetch: (request: Request) => Promise<Response>;
  readonly version?: string;
  readonly activeTurns?: () => number;
  /** Settles running turns before a restart releases the server. */
  readonly drain?: () => Promise<void>;
}

export interface BuiltinBootstrapOptions {
  readonly version: string;
  readonly directory: string;
  /** The bootstrap must replace OpenCode's scheduler nodes: Yuri owns the only scheduler. */
  readonly disableOpenCodeNativeAutomations: boolean;
  /** Optional in-process Y6 ProviderTransport. */
  readonly providerTransport?: ProviderTransport;
}

/** `ServerFetch.make`-compatible factory; resources are released with the Effect scope. */
export type BuiltinServerBootstrap = (
  options: BuiltinBootstrapOptions,
) => Effect.Effect<BuiltinServerHandler, unknown, Scope.Scope>;

export interface OpenCodeBuiltinDriverOptions extends BuiltinBootstrapOptions {
  readonly bus: CanonicalEventBusService;
  readonly db: SqliteDb;
  readonly bootstrap?: BuiltinServerBootstrap;
  /**
   * Module specifier or path of a local OpenCode server entry exporting `createBuiltinServerFetch` or
   * `ServerFetch`. Defaults to `YURI_OPENCODE_SERVER_ENTRY`.
   */
  readonly bundleModule?: string;
  readonly turnExecutor?: TurnExecutor;
  readonly catalog?: BuiltinCatalog;
  readonly loadCatalog?: () => Promise<BuiltinCatalog> | BuiltinCatalog;
  readonly historyReader?: BuiltinHistoryReader;
}

/** What an OpenCode server entry may export. */
interface ServerEntryModule {
  readonly createBuiltinServerFetch?: BuiltinServerBootstrap;
  readonly ServerFetch?: {
    readonly make: (
      options: BuiltinBootstrapOptions,
      config: { readonly overrides: ReadonlyArray<unknown> },
    ) => Effect.Effect<BuiltinServerHandler, unknown, Scope.Scope>;
  };
  /** `LayerNode.Replacements` that remove the native scheduler; only the entry knows its own nodes. */
  readonly automationReplacements?: ReadonlyArray<unknown>;
}

const loadBundle = (specifier: string) =>
  Effect.tryPromise(async (): Promise<BuiltinServerBootstrap> => {
    const target = path.isAbsolute(specifier) ? pathToFileURL(specifier).href : specifier;
    const mod = (await import(/* @vite-ignore */ target)) as ServerEntryModule;
    if (typeof mod.createBuiltinServerFetch === 'function') return mod.createBuiltinServerFetch;
    const server = mod.ServerFetch;
    if (typeof server?.make !== 'function') {
      throw new Error('Built-in OpenCode entry does not export createBuiltinServerFetch or ServerFetch');
    }
    return (options) =>
      Effect.suspend(() => {
        const overrides = options.disableOpenCodeNativeAutomations ? mod.automationReplacements : [];
        // Booting without the replacements would run a second scheduler next to Yuri's.
        return overrides
          ? server.make(options, { overrides })
          : Effect.fail(new Error('Built-in OpenCode entry cannot disable native automations'));
      });
  });

function bootServer(options: OpenCodeBuiltinDriverOptions): Effect.Effect<BuiltinServerHandler, unknown, Scope.Scope> {
  const entry = options.bundleModule ?? (process.env.YURI_OPENCODE_SERVER_ENTRY?.trim() || undefined);
  if (!options.bootstrap && !entry) {
    return Effect.acquireRelease(
      Effect.sync(() => createBuiltinEngine({ ...options, instanceId: BUILTIN_INSTANCE_ID })),
      (engine) => Effect.promise(() => engine.close()),
    );
  }
  return Effect.gen(function* () {
    const bootstrap = options.bootstrap ?? (yield* loadBundle(entry!));
    return yield* bootstrap({
      version: options.version,
      directory: options.directory,
      disableOpenCodeNativeAutomations: options.disableOpenCodeNativeAutomations,
      ...(options.providerTransport ? { providerTransport: options.providerTransport } : {}),
    });
  });
}

export class OpenCodeBuiltinDriver implements AgentRuntimeDriver {
  readonly kind = 'opencode-builtin' as const;
  private handler: BuiltinServerHandler | null = null;
  private serverScope: Scope.Closeable | null = null;
  private bootError: string | null = null;
  private readonly lifecycle = Semaphore.makeUnsafe(1);

  private constructor(private readonly options: OpenCodeBuiltinDriverOptions) {}

  /**
   * Boots inside the caller's scope. A configured server that fails to boot stays unavailable;
   * it is never replaced by the state engine.
   */
  static make(options: OpenCodeBuiltinDriverOptions): Effect.Effect<OpenCodeBuiltinDriver, never, Scope.Scope> {
    return Effect.gen(function* () {
      const driver = new OpenCodeBuiltinDriver(options);
      yield* Effect.addFinalizer(() => driver.stop());
      yield* driver.start();
      return driver;
    });
  }

  private start(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const scope = yield* Scope.make();
      const exit = yield* Effect.exit(Scope.provide(bootServer(this.options), scope));
      if (Exit.isSuccess(exit)) {
        this.serverScope = scope;
        this.handler = exit.value;
        this.bootError = null;
        return;
      }
      // Release whatever a partial boot acquired.
      yield* Scope.close(scope, exit);
      this.bootError = 'Built-in OpenCode failed to start';
    });
  }

  private stop(): Effect.Effect<void> {
    return Effect.suspend(() => {
      const scope = this.serverScope;
      this.serverScope = null;
      this.handler = null;
      return scope ? Scope.close(scope, Exit.void) : Effect.void;
    });
  }

  /** Releases the running server and boots a fresh one. Requests in between fail as unavailable. */
  restart(): Effect.Effect<void> {
    return this.lifecycle.withPermits(1)(
      Effect.gen({ self: this }, function* () {
        const previous = this.handler;
        this.handler = null;
        this.bootError = 'Built-in OpenCode is restarting';
        if (previous?.drain) yield* Effect.promise(() => previous.drain!().catch(() => {}));
        yield* this.stop();
        yield* this.start();
      }),
    ).pipe(Effect.uninterruptible);
  }

  readonly capabilities = () => this.handler?.providerTransportCapability
    ? { ...OPENCODE_BUILTIN_CAPABILITIES, builtinInProcess: false }
    : OPENCODE_BUILTIN_CAPABILITIES;

  readonly providerTransportCapability = (): ProviderTransportCapability =>
    this.handler?.providerTransportCapability?.() ?? (this.options.providerTransport
      ? { supported: true, mode: 'in-process', isolated: true }
      : {
          supported: false,
          mode: 'unsupported',
          isolated: true,
          reason: 'provider_transport_unconfigured',
        });

  readonly activeTurns = () => Effect.sync(() => this.handler?.activeTurns?.() ?? 0);

  readonly probe: AgentRuntimeDriver['probe'] = () =>
    Effect.succeed(
      this.handler
        ? { available: true, ready: true, version: this.handler.version ?? this.options.version, mode: 'builtin' as const }
        : {
            available: false,
            ready: false,
            version: null,
            mode: 'unavailable' as const,
            error: this.bootError ?? undefined,
          },
    );

  readonly handleRequest = (
    instance: RuntimeInstance,
    request: Request,
    strippedPath: string,
  ): Effect.Effect<Response, GatewayError> => {
    const handler = this.handler;
    if (!handler) {
      return Effect.fail(runtimeError(instance.id, 'BUILTIN_UNAVAILABLE', this.bootError ?? 'Unavailable', false));
    }
    return Effect.tryPromise({
      try: () => {
        const url = new URL(request.url);
        const query = strippedPath.indexOf('?');
        url.pathname = query < 0 ? strippedPath : strippedPath.slice(0, query);
        if (query >= 0) url.search = strippedPath.slice(query);
        const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
        return handler.fetch(
          new Request(url, {
            method: request.method,
            headers: request.headers,
            signal: request.signal,
            ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
          } as RequestInit),
        );
      },
      catch: () => runtimeError(instance.id, 'BUILTIN_REQUEST_FAILED', 'Built-in OpenCode request failed'),
    });
  };

  readonly openSession: AgentRuntimeDriver['openSession'] = (instance, spec) =>
    Effect.gen({ self: this }, function* () {
      const send = (request: Request, path: string) => this.handleRequest(instance, request, path);
      const path = spec.sessionId ? `/api/session/${encodeURIComponent(spec.sessionId)}` : '/api/session';
      const [providerID, ...model] = spec.model?.split('/') ?? [];
      const response = yield* send(
        new Request(
          `http://runtime.invalid${path}`,
          spec.sessionId
            ? undefined
            : {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  location: { directory: spec.directory },
                  title: spec.title,
                  agent: spec.agent,
                  metadata: spec.metadata,
                  ...(spec.model ? { model: { providerID, id: model.join('/') } } : {}),
                }),
              },
        ),
        path,
      );
      const payload = yield* Effect.tryPromise({
        try: () => response.json() as Promise<{ data?: { id?: string } }>,
        catch: () => runtimeError(instance.id, 'RUNTIME_INVALID_RESPONSE', 'Runtime returned an invalid response'),
      });
      const sessionId = response.ok ? payload.data?.id : undefined;
      if (!sessionId) {
        return yield* Effect.fail(runtimeError(instance.id, 'SESSION_OPEN_FAILED', 'Runtime did not open the session'));
      }
      return openCodeSessionHandle({
        instance,
        sessionId,
        directory: spec.directory,
        bus: this.options.bus,
        send,
      });
    });
}
