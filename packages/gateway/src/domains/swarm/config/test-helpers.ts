import type { Handler, Identity, Mutation, Network, Offer, Replica } from '../contracts.ts';

export function makeIdentity(deviceId: string, instanceId = `inst-${deviceId}`): Identity {
  return {
    issuerId: 'issuer-test',
    accountId: 'acc-1',
    networkId: 'net-1',
    appId: 'yuri',
    deviceId,
    instanceId,
  };
}

export function createTestReplica(): Replica {
  const scopes = new Map<string, Map<string, (string | null)[]>>();
  const vectors = new Map<string, Record<string, number>>();
  const listeners = new Set<(scope: string, keys: readonly string[]) => void>();
  let seq = 0;

  return {
    get(scope, key) {
      return scopes.get(scope)?.get(key) ?? [];
    },
    *scan(scope, prefix) {
      const table = scopes.get(scope);
      if (!table) return;
      for (const [key, values] of table) {
        if (key.startsWith(prefix)) yield [key, values] as [string, readonly (string | null)[]];
      }
    },
    async write(scope, changes: readonly Mutation[]) {
      let table = scopes.get(scope);
      if (!table) {
        table = new Map();
        scopes.set(scope, table);
      }
      const changedKeys: string[] = [];
      for (const { key, value } of changes) {
        table.set(key, [value]);
        changedKeys.push(key);
      }
      const vec = vectors.get(scope) ?? {};
      seq += 1;
      vec.local = seq;
      vectors.set(scope, { ...vec });
      for (const listener of listeners) listener(scope, changedKeys);
    },
    vector(scope) {
      return { ...(vectors.get(scope) ?? {}) };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function createTestNetwork(self: Identity): Network {
  const offers = new Map<string, { offer: Offer; handler: Handler }>();
  let counter = 0;
  return {
    self,
    list(service) {
      return [...offers.values()].filter((entry) => entry.offer.service === service).map((entry) => entry.offer);
    },
    publish(service, metadata, handler) {
      counter += 1;
      const id = `${self.instanceId}:${service}:${counter}`;
      const offer: Offer = {
        id,
        service,
        instanceId: self.instanceId,
        deviceId: self.deviceId,
        revision: String(counter),
        expiresAt: Date.now() + 60_000,
        metadata,
      };
      offers.set(id, { offer, handler });
      return () => {
        offers.delete(id);
      };
    },
    async request(eligible, request) {
      const target = eligible[0];
      if (!target) return Response.json({ error: 'No eligible offers' }, { status: 503 });
      const entry = offers.get(target.id);
      if (!entry) return Response.json({ error: 'Offer unavailable' }, { status: 503 });
      return entry.handler(request, { principal: self, signal: request.signal });
    },
  };
}
