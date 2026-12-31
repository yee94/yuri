import { signal } from 'nsh';
import { getNativeSwarmTransport, swarmStatus } from './state';
import { executeWithFailover, filterEligibleOffers, rankSwarmRoutes } from './swarm-selector';
import { mobileSwarmAuthorizedAccountKey } from './mobile-swarm-home';
import type { SettingsRequest } from './settings-protocol';

/** Monotonic signal incremented when memory policy changes so open panels refresh immediately. */
export const memoryPolicyVersion = signal(0);

export function notifyMemoryPolicyChanged() {
  memoryPolicyVersion.set(memoryPolicyVersion() + 1);
}

// Keep detail reads and edits on the same replica as the selected page.
export function mobileMemoryRequest(account: string): SettingsRequest {
  const native = getNativeSwarmTransport();
  const owners = new Map<string, string>();
  const current = () => native === getNativeSwarmTransport() && mobileSwarmAuthorizedAccountKey(swarmStatus()) === account;
  return async (path, method = 'GET', body) => {
    if (!native || !current()) throw new Error('retired');
    const service = path.startsWith('/api/yuri/swarm/usage/') ? 'usage' : 'knowledge';
    const { transport } = native;
    if (!transport.listRoutes(service).length) await native.startWatch(service, 1);
    const now = Date.now(), routes = transport.listRoutes(service);
    const eligible = filterEligibleOffers(routes.map(r => r.offer), { service, now, requiredMajor: 1 });
    const available = new Set(eligible.ready.map(o => o.id));
    const owner = owners.get(service);
    const ranked = rankSwarmRoutes(routes.filter(r => available.has(r.offer.id) && (!owner || r.offer.instanceId === owner)), { now, env: transport.networkEnvironment() });
    return executeWithFailover(ranked, async route => {
      if (!current()) throw new Error('retired');
      const res = await transport.request(route, { service, path, method: method === 'POST' ? 'POST' : 'GET', body });
      if (!current() || res.status < 200 || res.status >= 300) throw new Error('unavailable');
      owners.set(service, route.offer.instanceId);
      return res.body;
    });
  };
}
