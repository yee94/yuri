import { setupTourSteps, type SetupTourStep } from './setup-tour-core';

export type SetupTourProgress = { step: SetupTourStep; dismissed: boolean };
/** Ordinary device UI progress only: no credentials, operation leases or write
 * journals. Serialization prevents an older asynchronous save winning last. */
export function createSetupTourProgress(storage: { getItem: (key: string) => Promise<string | null>; setItem: (key: string, value: string) => Promise<unknown> }) {
  const key = 'yuri-nsh-setup-tour', entries = new Map<string, SetupTourProgress>();
  let loaded: Promise<void> | null = null, writes = Promise.resolve();
  const load = () => (loaded ??= (async () => {
    const raw = await storage.getItem(key);
    if (!raw) return;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_tour_progress');
    for (const [host, item] of Object.entries(value)) {
      if (!item || typeof item !== 'object' || !('step' in item) || !('dismissed' in item) || typeof item.dismissed !== 'boolean') continue;
      const step = setupTourSteps.find(s => s === item.step);
      if (step) entries.set(host, { step, dismissed: item.dismissed });
    }
  })());
  return {
    async read(hostID: string) { await load(); return entries.get(hostID); },
    save(hostID: string, progress: SetupTourProgress) {
      const snapshot = { ...progress };
      return (writes = writes.catch(() => {}).then(async () => { await load(); entries.set(hostID, snapshot); await storage.setItem(key, JSON.stringify(Object.fromEntries(entries))); }));
    },
  };
}
