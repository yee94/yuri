import { isDeepStrictEqual } from 'node:util';
import { Context, Effect, Layer } from 'effect';
import { GatewayConfig, type GatewayConfigData } from '../../core/config.ts';
import { NativeEngine, type NativeEngineService } from '../../core/native-engine.ts';
import { RouteTier, type GatewayRouter } from '../../core/router.ts';
import { SqliteManager, type SqliteDb } from '../../core/sqlite.ts';
import { createConfigService, type ConfigServiceDeps } from '../config/service.ts';
import { createSettingsStore, localProjects, type SettingsStore } from '../config/settings-store.ts';
import { createOpsService, type OpsServiceDeps } from '../ops/service.ts';
import { createRemoteHostsService, type RemoteHostsDeps } from '../remote-hosts/service.ts';
import { createCodeNavigationService, type CodeNavigationServiceDeps } from './code-navigation.ts';
import { createFsService } from './fs-service.ts';
import { createGitService, type GitServiceDeps } from './git-service.ts';
import { createProjectsPreviewTerminal, type ProjectsDeps } from './projects-preview-terminal.ts';
import { createTerminalService, type TerminalServiceDeps } from './terminal-service.ts';

/** Integrations owned by other domains. Each one is optional and fails closed when absent. */
export interface WorkspaceConfigOpsOptions {
  readonly fetchImpl?: typeof fetch;
  readonly runtimeRequest?: ConfigServiceDeps['runtimeRequest'];
  readonly config?: Omit<ConfigServiceDeps, 'config' | 'settings' | 'runtimeRequest' | 'fetchImpl'>;
  readonly queue?: GitServiceDeps['queue'];
  readonly onTopologyChanged?: GitServiceDeps['onTopologyChanged'];
  readonly onProjectsChanged?: () => void;
  readonly terminalDelegate?: ProjectsDeps['terminalDelegate'];
  readonly terminal?: Omit<TerminalServiceDeps, 'config'>;
  readonly codeNavigation?: Omit<CodeNavigationServiceDeps, 'config' | 'native' | 'fs'>;
  readonly githubFactory?: ProjectsDeps['githubFactory'];
  readonly authorizeRemoteHosts?: RemoteHostsDeps['authorize'];
  readonly publishRemoteHostEvent?: RemoteHostsDeps['publishEvent'];
  readonly ops?: Omit<OpsServiceDeps, 'config' | 'settings' | 'fetchImpl'>;
}

export interface WorkspaceConfigOpsServices {
  readonly config: GatewayConfigData;
  readonly native: NativeEngineService;
  readonly remoteHostsDb: SqliteDb;
  readonly options?: WorkspaceConfigOpsOptions;
}

/** Settings keys that make up the shared project catalog and its order on every client. */
const PROJECT_CATALOG_KEYS = ['projects', 'hubProjectLayout', 'projectSortOrder'] as const;

/**
 * Every project catalog write (settings PUT, project routes, host-side registration) goes through
 * this store, so other clients are notified from the single persistence point.
 */
function notifyingSettingsStore(store: SettingsStore, onProjectsChanged: (() => void) | undefined): SettingsStore {
  if (!onProjectsChanged) return store;
  return {
    read: store.read,
    persist: async (changes) => {
      let changed = false;
      const next = await store.persist(async (current) => {
        const resolved = typeof changes === 'function' ? await changes(current) : changes;
        changed = PROJECT_CATALOG_KEYS.some((key) => Object.hasOwn(resolved, key) && !isDeepStrictEqual(resolved[key], current[key]));
        return resolved;
      });
      if (changed) onProjectsChanged();
      return next;
    },
  };
}

export function registerWorkspaceConfigOpsRoutes(router: GatewayRouter, services: WorkspaceConfigOpsServices) {
  const { config, native, remoteHostsDb, options = {} } = services;
  const { fetchImpl } = options;
  const settings = notifyingSettingsStore(createSettingsStore(config), options.onProjectsChanged);
  const git = createGitService({ config, native, queue: options.queue, onTopologyChanged: options.onTopologyChanged });
  const fs = createFsService({ config, native, settings });
  const codeNavigation = createCodeNavigationService({ ...options.codeNavigation, config, native, fs });
  const projects = createProjectsPreviewTerminal({
    config,
    settings,
    fetchImpl,
    terminalDelegate: options.terminalDelegate,
    githubFactory: options.githubFactory,
    assertPreviewFileAllowed: fs.assertPreviewFileAllowed,
  });
  const terminal = options.terminalDelegate
    ? null
    : createTerminalService({ ...options.terminal, config });
  const remoteHosts = createRemoteHostsService({
    config,
    db: remoteHostsDb,
    fetchImpl,
    version: options.config?.version,
    authorize: options.authorizeRemoteHosts,
    isOwner: options.ops?.isOwner,
    publishEvent: options.publishRemoteHostEvent,
    listLocalProjects: async () => {
      const saved = await settings.read().catch(() => ({}));
      return localProjects(saved).map((project) => ({
        id: project.id,
        path: project.path,
        ...(typeof project.label === 'string' && project.label.trim() ? { label: project.label.trim() } : {}),
      }));
    },
  });
  const configService = createConfigService({
    ...options.config,
    config,
    settings,
    hubId: remoteHosts.hubId,
    runtimeRequest: options.runtimeRequest,
    fetchImpl,
  });
  const ops = createOpsService({
    ...options.ops,
    currentVersion: options.ops?.currentVersion ?? options.config?.version,
    runtimeRequest: options.ops?.runtimeRequest ?? options.runtimeRequest,
    config,
    settings,
    fetchImpl,
  });

  remoteHosts.register(router, RouteTier.YURI_REMOTE_HOSTS);
  fs.register(router, { resolveIdentity: git.resolveIdentity });
  codeNavigation.register(router);
  git.register(router);
  projects.register(router);
  terminal?.register(router);
  configService.register(router);
  ops.register(router);

  const close = async () => {
    remoteHosts.close();
    await Promise.all([ops.close(), codeNavigation.close(), terminal ? terminal.close() : Promise.resolve()]);
  };

  return { settings, fs, codeNavigation, git, projects, terminal, configService, remoteHosts, remoteHostsDb, ops, close };
}

export type WorkspaceConfigOpsRegistration = ReturnType<typeof registerWorkspaceConfigOpsRoutes>;

export class WorkspaceConfigOps extends Context.Service<
  WorkspaceConfigOps,
  { readonly register: (router: GatewayRouter, options?: WorkspaceConfigOpsOptions) => WorkspaceConfigOpsRegistration }
>()('@yuriai/gateway/WorkspaceConfigOps') {}

export const WorkspaceConfigOpsLive = Layer.effect(
  WorkspaceConfigOps,
  Effect.gen(function* () {
    const config = yield* GatewayConfig;
    const native = yield* NativeEngine;
    const sqlite = yield* SqliteManager;
    const remoteHostsDb = yield* sqlite.open(config.remoteHostsDbPath);
    const registrations: WorkspaceConfigOpsRegistration[] = [];
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await Promise.all(registrations.map((registration) => registration.close()));
      }),
    );
    return {
      register: (router: GatewayRouter, options?: WorkspaceConfigOpsOptions) => {
        const registration = registerWorkspaceConfigOpsRoutes(router, { config, native, remoteHostsDb, options });
        registrations.push(registration);
        return registration;
      },
    };
  }),
);
