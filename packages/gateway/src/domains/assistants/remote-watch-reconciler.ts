import { executionTargetKey } from './assign.ts';

/** Dynamic payloads (tool arguments, SDK rows, injected ports) are validated at runtime. */
type Loose = any;

/** Coalesce one machine's watch demand, without caching authority or message bodies. */
export function createRemoteWatchReconciler(readBatch: Loose) {
  const hosts = new Map();
  let closed = false;
  return {
    reconcile(watch: Loose, changed: Loose = false) {
      if (closed) return Promise.resolve();
      const key = executionTargetKey(watch.target);
      let host = hosts.get(key);
      if (!host) {
        host = { pending: new Map(), reading: new Set(), flight: null };
        hosts.set(key, host);
      }
      if (changed || !host.reading.has(watch.sessionID)) host.pending.set(watch.sessionID, watch);
      if (!host.flight) {
        host.flight = Promise.resolve().then(async () => {
          try {
            while (!closed && host.pending.size) {
              const batch = [...host.pending.values()];
              host.pending.clear();
              host.reading = new Set(batch.map((item: Loose) => item.sessionID));
              try { await readBatch(batch, (watch: Loose) => !closed && !host.pending.has(watch.sessionID)); }
              catch { /* Durable watches remain pending for the next event or reconciliation. */ }
              finally { host.reading.clear(); }
            }
          } finally { hosts.delete(key); }
        });
      }
      return host.flight;
    },
    invalidate(watch: Loose) {
      const host = hosts.get(executionTargetKey(watch.target));
      if (!closed && host?.reading.has(watch.sessionID)) host.pending.set(watch.sessionID, watch);
    },
    close() {
      closed = true;
      for (const host of hosts.values()) host.pending.clear();
      hosts.clear();
    },
  };
}
