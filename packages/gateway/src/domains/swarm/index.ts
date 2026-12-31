import { RouteTier, type GatewayRouter } from '../../core/router.ts';
import { httpError, route } from '../auth/http.ts';
import { isGatewayOwner, type AuthSecurity } from '../auth/service.ts';
import { createNetworkService } from './network/index.ts';
import { createSwarmService } from './service.ts';
import { startFeatures, type FeatureBindings } from './features.ts';
import type { AgentHostAccess } from '../remote-hosts/fleet-types.ts';
import path from 'node:path';

export function registerSwarmRoutes(router: GatewayRouter, auth: AuthSecurity, options: FeatureBindings & {
  dataDir: string;
  instanceId: string;
  hostAccess: () => Promise<AgentHostAccess>;
}) {
  const accounts = createNetworkService({ dataDir: options.dataDir, appId: 'yuri', profile: { instanceId: options.instanceId } });
  const swarm = createSwarmService(path.join(options.dataDir, 'swarm'), accounts,
    (network, directory, signal, policies) => startFeatures(network, directory, signal, policies, { ...options, accounts }), options.hostAccess);
  router.all('/api/yuri/swarm/*', route(async (ctx) => {
    if (!(await isGatewayOwner(ctx, auth))) throw httpError(403, 'Owner access required', 'OWNER_REQUIRED');
    if (ctx.request.method === 'GET' && ctx.url.pathname === '/api/yuri/swarm/migration/gate' && options.migration?.runtimeGate) {
      return Response.json(options.migration.runtimeGate.snapshot(), {
        headers: { 'cache-control': 'private, no-store' },
      });
    }
    return swarm.handle(ctx.request);
  }), RouteTier.YURI_DOMAINS);
  return swarm;
}
