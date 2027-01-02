import { RouteTier, type GatewayRouter } from '../../core/router.ts';
import { httpError, route } from '../auth/http.ts';
import { isGatewayOwner, type AuthSecurity } from '../auth/service.ts';
import { createNetworkService } from './network/index.ts';
import { createSwarmService } from './service.ts';
import { swarmRollout } from './rollout.ts';
import { startFeatures, type FeatureBindings } from './features.ts';
import type { HostAccess } from './permissions.ts';
import path from 'node:path';

export {
  createHostUpdateTaskSource,
  createSessionIndexTaskSource,
  type LocalTaskSource,
  type Task,
  type TaskAction,
  type TaskDetail,
  type TaskKind,
  type TaskProgress,
  type TaskState,
} from './tasks/index.ts';

export function registerSwarmRoutes(router: GatewayRouter, auth: AuthSecurity, options: FeatureBindings & {
  dataDir: string;
  hostAccess: HostAccess;
}) {
  // The workspace monitor applies its persisted choice (default on) after identity verification.
  const { routingMode } = swarmRollout(process.env);
  const accounts = createNetworkService({ dataDir: options.dataDir, appId: 'yuri', policy: { allowRelay: false, routingMode } });
  const taskEventBus = options.tasks?.eventBus ?? options.automation?.eventBus;
  const swarm = createSwarmService(
    path.join(options.dataDir, 'swarm'),
    accounts,
    (network, directory, signal, policies, localBridge) =>
      startFeatures(network, directory, signal, policies, {
        ...options,
        accounts,
        tasks: {
          ...options.tasks,
          ...(taskEventBus ? { eventBus: taskEventBus } : {}),
          ...(localBridge ? { localBridge } : {}),
        },
      }),
    options.hostAccess,
    {
      ...(taskEventBus ? { eventBus: taskEventBus } : {}),
      ...(options.tasks?.localSources ? { localSources: options.tasks.localSources } : {}),
      ...(options.tasks?.deviceName ? { deviceName: options.tasks.deviceName } : {}),
    },
  );
  router.all('/api/yuri/swarm/*', route(async (ctx) => {
    if (!(await isGatewayOwner(ctx, auth))) throw httpError(403, 'Owner access required', 'OWNER_REQUIRED');
    if (ctx.request.method === 'POST' && ctx.url.pathname.startsWith('/api/yuri/swarm/tasks/')) {
      const actor = ctx.auth ?? await auth.authenticate(ctx.request, { allowUrlToken: false });
      if (ctx.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
        throw httpError(415, 'JSON required', 'JSON_REQUIRED');
      }
      const origin = ctx.headers.get('origin');
      if (actor?.method === 'loopback' || (actor?.method === 'cookie' &&
        (ctx.headers.get('sec-fetch-site') === 'cross-site' || (origin && origin !== ctx.url.origin)))) {
        throw httpError(403, 'Authenticated owner required', 'OWNER_REQUIRED');
      }
      if (ctx.url.pathname === '/api/yuri/swarm/tasks/local' &&
        (!actor?.clientId || (await auth.clients.get(actor.clientId))?.clientKind !== 'desktop-local')) {
        throw httpError(403, 'Local desktop required', 'LOCAL_DESKTOP_REQUIRED');
      }
    }
    return swarm.handle(ctx.request);
  }), RouteTier.YURI_DOMAINS);
  return swarm;
}
