import { isRecord } from '../../core/values.ts';
import { readBody } from '../auth/http.ts';
import type { Feature, Network, Offer } from './contracts.ts';

type Target = { deviceId: string; instanceId: string };
export type NodeUpdater = {
  get(): Promise<{ supported: boolean; currentVersion: string; channel: string; checkError?: string | null;
    update: Record<string, unknown> | null; operation: Record<string, unknown> | null }>;
  start(plan: Record<string, unknown>): Promise<Record<string, unknown>>;
};

const service = 'node-update';
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const key = (node: Target) => JSON.stringify([node.deviceId, node.instanceId]);
const valid = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 512 && id.trim() === id;

export function createNodes(network: Network, updater: NodeUpdater): Feature {
  // The destination alone resolves the channel, version and installation plan.
  const close = network.publish(service, { protocol: 1 }, async (request, caller) => {
    const path = new URL(request.url).pathname;
    if (request.method !== 'POST' || (path !== '/check' && path !== '/update')) return json({}, 404);
    const info = await updater.get();
    const currentVersion = info.currentVersion;
    const version = info.update?.version;
    if (!info.supported) return json({ currentVersion, state: 'unsupported' });
    if (info.checkError) return json({ currentVersion, state: 'failed' });
    const status = info.operation?.status;
    if (['checking','downloading','installing','restarting'].includes(String(status))) return json({ currentVersion, state: 'updating' });
    if (!info.update) return json({ currentVersion, state: status === 'failed' ? 'failed' : 'current' });
    if (path === '/check') return json({ currentVersion, version, state: status === 'failed' ? 'failed' : 'available' });
    caller.signal.throwIfAborted();
    const operation = await updater.start({ version, channel: info.channel, planId: info.update.planId });
    return json({ currentVersion, version, state: operation.status === 'succeeded' ? 'current' : 'accepted' });
  });

  return { close, async handle(request, caller) {
    const path = new URL(request.url).pathname;
    const list = path === '/api/yuri/swarm/nodes' && request.method === 'GET';
    const action = /^\/api\/yuri\/swarm\/nodes\/(check|update)$/.exec(path)?.[1];
    if (!list && (!action || request.method !== 'POST')) return json({}, 404);
    const groups = new Map<string, Offer[]>();
    const offers = await (network.syncService?.(service) ?? network.list(service));
    for (const offer of offers) {
      if (offer.service !== service || offer.deviceId === network.self.deviceId || offer.expiresAt <= Date.now()) continue;
      const id = key(offer);
      const group = groups.get(id) ?? [];
      group.push(offer);
      groups.set(id, group);
    }
    if (list) return json({ nodes: [...groups.values()].map(([offer]) => ({ deviceId: offer!.deviceId, instanceId: offer!.instanceId })) });
    const { targets } = await readBody(request);
    if (!Array.isArray(targets) || !targets.length || targets.length > 128) return json({code:'invalid_targets'},400);
    const selection = new Map<string, Target>();
    for (const target of targets) {
      if (!isRecord(target) || !valid(target.deviceId) || !valid(target.instanceId) || target.deviceId === network.self.deviceId) return json({code:'invalid_target'},400);
      const node = { deviceId: target.deviceId, instanceId: target.instanceId };
      selection.set(key(node), node);
    }
    const work = [...selection.values()];
    const results: Array<Target & { state: string }> = [];
    let next = 0;
    const run = async () => {
      while (next < work.length) {
        caller.signal.throwIfAborted();
        const index = next++;
        const target = work[index]!;
        const routes = groups.get(key(target));
        if (!routes) { results[index] = { ...target, state: 'offline' }; continue; }
        try {
          const response = await network.request(routes, new Request(`http://node.internal/${action}`, {
            method: 'POST', signal: AbortSignal.any([caller.signal, AbortSignal.timeout(30000)]),
          }));
          if (!response.ok) {
            await response.body?.cancel();
            results[index] = { ...target, state: response.status === 403 ? 'denied' : 'failed' };
            continue;
          }
          const record = await response.json();
          if (!isRecord(record) || typeof record.state !== 'string') throw new Error('invalid_result');
          results[index] = { ...target, state: record.state,
            ...(valid(record.currentVersion) && { currentVersion: record.currentVersion }),
            ...(valid(record.version) && { version: record.version }) };
        } catch {
          results[index] = { ...target, state: action === 'update' ? 'unknown' : 'failed' };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, work.length) }, run));
    return json({ nodes: results });
  } };
}
