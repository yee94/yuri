import { record, text, unwrap } from './model';
import type { ContextUsageProvider, ContextUsageScope, ContextUsageSnapshot } from './context-usage-core';

/** Catalog parsing only; selection is always an exact provider/model identity lookup. */
export function contextUsageProvidersFrom(payload: unknown): ContextUsageProvider[] {
  const root = record(payload);
  if (root.schemaVersion !== 1 || root.ok === false || !Array.isArray(root.providers)) throw new Error('Invalid context overview catalog');
  return root.providers.map(raw => {
    const p = record(raw), models = record(p.models);
    if (!text(p.id) || !p.models || typeof p.models !== 'object' || Array.isArray(p.models)) throw new Error('Invalid context overview provider');
    return { id: text(p.id), name: text(p.name) || undefined, models: Object.entries(models).map(([k, rm]) => { const m = record(rm), l = record(m.limit); return { id: text(m.id) || k, name: text(m.name) || undefined, ...(typeof l.context === 'number' && Number.isFinite(l.context) ? { limit: { context: l.context } } : {}) }; }) };
  });
}

export function contextUsageSessionFrom(payload: unknown, scope: ContextUsageScope): ContextUsageSnapshot['session'] {
  const s = record(unwrap(payload)), dir = text(record(s.location).directory) || text(s.directory), time = record(s.time);
  if (s.id !== scope.sessionID || (dir && dir !== scope.directory)) throw new Error('Context overview session scope mismatch');
  return { id: scope.sessionID, title: text(s.title) || undefined, time: { ...(typeof time.created === 'number' && Number.isFinite(time.created) ? { created: time.created } : {}) } };
}

/** Optional cold page read. Already held authoritative session/catalog snapshots bypass GETs. */
export async function readContextUsageMetadata(options: { scope: ContextUsageScope; read: (path: string) => Promise<unknown>; session?: ContextUsageSnapshot['session']; providers?: ContextUsageProvider[] }) {
  const scope = { ...options.scope }, dir = encodeURIComponent(scope.directory);
  const [session, providers] = await Promise.all([
    options.session ? Promise.resolve(contextUsageSessionFrom(options.session, scope)) : options.read(`/api/session/${encodeURIComponent(scope.sessionID)}?directory=${dir}`).then(p => contextUsageSessionFrom(p, scope)),
    options.providers ? Promise.resolve(options.providers) : options.read(`/api/config/catalog/providers?directory=${dir}`).then(contextUsageProvidersFrom),
  ]);
  return { session, providers };
}
