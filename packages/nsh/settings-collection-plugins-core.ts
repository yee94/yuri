import type { Row } from './model';
import { readSettingsCollection, type SettingsRequest, type SettingsRequestLane } from './settings-protocol';
import { findRuntimeMatches, nativePluginRewrite, nativePluginTarget, readNativePluginInventory, readNativePluginRegistry, resolveUpdateFlag, updateNativePlugin, type PluginRuntimeInfo } from './settings-plugin-runtime-core';
import { collectionValuesEqual } from './settings-collection-value';

export type CollectionPluginResult = { id: string; state: 'updated' | 'unknown' | 'failed'; message?: string };
type Receipt = { item: Row; target: string; spec: string | null; version?: string; before: string[] };
const knownSource = (item: Row) => typeof item.sourcePath === 'string' && !!item.sourcePath && (item.scope === 'user' || item.scope === 'project');
const sameOrigin = (row: Row, item: Row) => row.sourcePath === item.sourcePath && row.scope === item.scope && !row.file;

/** Per-entry receipts survive a partial batch; an uncertain update is never replayed. */
export function createCollectionPluginUpdates(send: SettingsRequest, current: () => boolean, directory?: string) {
  const results = new Map<string, CollectionPluginResult>(), fingerprints = new Map<string, string>(), receipts = new Map<string, Receipt>();
  let busy = false;
  const valid = (lane: SettingsRequestLane) => current() && lane.current();
  async function reconcile(lane: SettingsRequestLane = { request: send, current }) {
    if (busy || !valid(lane)) return;
    busy = true;
    try {
      let entries: Promise<Row[]> | undefined, inventory: Promise<PluginRuntimeInfo[]> | undefined;
      for (const [id, receipt] of receipts) {
        if (!valid(lane)) return;
        if (results.get(id)?.state !== 'unknown') continue;
        try {
          let confirmed = false;
          if (receipt.spec) {
            if (!knownSource(receipt.item)) continue;
            const rows = await (entries ??= readSettingsCollection(lane.request, 'plugins', directory));
            const matches = rows.filter(row => sameOrigin(row, receipt.item) && row.spec === receipt.spec && collectionValuesEqual(row.options || {}, receipt.item.options || {}));
            confirmed = matches.length === 1 && typeof matches[0].id === 'string' && !rows.some(row => sameOrigin(row, receipt.item) && row.spec === receipt.target);
          } else {
            if (typeof receipt.item.id !== 'string' || !receipt.item.id.trim() || !knownSource(receipt.item)) continue;
            const rows = await (entries ??= readSettingsCollection(lane.request, 'plugins', directory));
            if (!rows.some(row => row.id === receipt.item.id && row.spec === receipt.target && sameOrigin(row, receipt.item) && collectionValuesEqual(row.options || {}, receipt.item.options || {}))) continue;
            const target = nativePluginTarget(receipt.item);
            const packages = (target ? findRuntimeMatches(target, await (inventory ??= readNativePluginInventory(lane.request, directory))) : []).filter(item => item.source.kind === 'package');
            confirmed = packages.length > 0 && packages.every(item => item.source.kind === 'package' && item.source.target === receipt.target && !item.source.updating && !item.source.outdated && typeof item.source.version === 'string' && (receipt.version ? item.source.version === receipt.version : receipt.before.length > 0 && !receipt.before.includes(item.source.version)));
          }
          if (!valid(lane)) return;
          if (confirmed) { results.set(id, { id, state: 'updated' }); receipts.delete(id); }
        } catch (error) {
          if (!valid(lane)) return;
          results.set(id, { id, state: 'unknown', message: error instanceof Error ? error.message : 'Plugin verification failed' });
        }
      }
    } finally { busy = false; }
  }
  return {
    results: () => [...results.values()],
    reconcile,
    async update(items: readonly Row[], lane: SettingsRequestLane = { request: send, current }) {
      if (busy || !current()) return;
      busy = true;
      try {
        const updatedRuntimeTargets = new Set<string>();
        for (const item of items) {
          if (!valid(lane)) return;
          const id = String(item.id || item.spec || ''), target = nativePluginTarget(item);
          if (!id || target?.kind !== 'package' || results.get(id)?.state === 'unknown') continue;
          if ([...receipts.values()].some(r => r.spec ? (!knownSource(r.item) || r.item.sourcePath === item.sourcePath && r.item.scope === item.scope) && (r.target === target.target || r.spec === target.target) : r.target === target.target)) continue;
          let attempted = false;
          try {
            const registry = await readNativePluginRegistry(lane.request, target.target, directory);
            if (!valid(lane)) return;
            const fingerprint = JSON.stringify([target.target, registry?.latestVersion]);
            if (results.get(id)?.state === 'updated' && fingerprints.get(id) === fingerprint) continue;
            fingerprints.set(id, fingerprint);
            const spec = nativePluginRewrite(registry);
            if (!spec && updatedRuntimeTargets.has(target.target)) continue;
            let before: string[] = [];
            if (!spec) {
              try {
                const matches = findRuntimeMatches(target, await readNativePluginInventory(lane.request, directory));
                if (resolveUpdateFlag(matches) !== 'available') continue;
                before = matches.flatMap(m => m.source.kind === 'package' && typeof m.source.version === 'string' ? [m.source.version] : []);
              } catch { /* The explicit update remains available; missing version authority cannot confirm its later receipt. */ }
              if (!valid(lane)) return;
            }
            receipts.set(id, { item: { id: item.id, spec: item.spec, scope: item.scope, sourcePath: item.sourcePath, options: JSON.parse(JSON.stringify(item.options || {})) }, target: target.target, spec, version: typeof registry?.latestVersion === 'string' ? registry.latestVersion : undefined, before });
            attempted = true; results.set(id, { id, state: 'unknown' });
            const result = await updateNativePlugin(lane.request, target, String(item.id || ''), registry, directory, () => valid(lane));
            if (valid(lane)) { results.set(id, { id, state: 'updated', message: result.warning }); receipts.delete(id); if (!spec) updatedRuntimeTargets.add(target.target); }
          } catch (error) {
            if (!current()) return;
            results.set(id, { id, state: attempted ? 'unknown' : 'failed', message: error instanceof Error ? error.message : 'Plugin update failed' });
          }
        }
      } finally { busy = false; }
    },
  };
}
