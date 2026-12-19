import { GatewayHttpError } from '../../core/errors.ts';
import type { makeRemoteTaskOpenCodeClient } from '../gui-customization/projects-remote.ts';
import type { DelegateInput } from './types.ts';

export type FleetCatalog = Map<string, readonly string[]>;
export type Selection = { model: { providerID: string; modelID: string }; variant?: string };

export async function readFleetCatalog(client: ReturnType<typeof makeRemoteTaskOpenCodeClient>, directory?: string, signal?: AbortSignal): Promise<FleetCatalog> {
  const location = directory ? { location: { directory } } : undefined;
  const options = { signal: AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]) };
  for (let attempt = 0; attempt < 2; attempt++) {
    const [providers, models] = await Promise.all([client.provider.list(location, options), client.model.list(location, options)]);
    const connected = new Set(providers.data.map(provider => provider.id));
    if (!connected.size || !models.data.length) continue;
    const result: FleetCatalog = new Map();
    for (const model of models.data) {
      if (!connected.has(model.providerID) || model.enabled === false) continue;
      result.set(`${model.providerID}/${model.id}`, model.variants?.map(v => v.id) ?? []);
    }
    return result;
  }
  throw new GatewayHttpError({ status: 503, code: 'model_catalog_unavailable', message: 'No connected model catalog. Check target providers and retry fleet-list with host.' });
}

export function parseSelection(raw: DelegateInput['model']): Selection | undefined {
  if (raw === undefined) return;
  const slash = typeof raw === 'string' ? raw.indexOf('/') : -1;
  const value = typeof raw === 'string' ? { providerID: raw.slice(0, Math.max(0, slash)), modelID: raw.slice(slash + 1), variant: undefined } : raw;
  const valid = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\s\p{Cc}]/u.test(v);
  if (!valid(value?.providerID) || value.providerID.includes('/') || !valid(value.modelID) || (value.variant !== undefined && !valid(value.variant))) {
    throw new GatewayHttpError({ status: 400, code: 'validation_error', message: 'Specify model as providerID/modelID with an optional variant in object form.' });
  }
  return { model: { providerID: value.providerID, modelID: value.modelID }, variant: value.variant === 'default' ? undefined : value.variant };
}

export function checkSelection(catalog: FleetCatalog, selection?: Selection) {
  const wanted = selection?.model;
  const key = wanted && `${wanted.providerID}/${wanted.modelID}`;
  const variants = key && catalog.get(key);
  if (variants && (!selection?.variant || variants.includes(selection.variant))) return;
  const tokens = (s: string) => s.toLowerCase().match(/[a-z]+|[0-9]+/g) ?? [];
  const target = new Set(tokens(wanted?.modelID ?? ''));
  const score = (entry: string) => {
    const id = entry.slice(entry.indexOf('/') + 1);
    const parts = new Set(tokens(id));
    const overlap = [...parts].filter(part => target.has(part)).length;
    return (id === wanted?.modelID ? 10 : 0) + overlap / (target.size + parts.size || 1) + (entry.startsWith(`${wanted?.providerID}/`) ? 0.01 : 0);
  };
  const ranked = [...catalog.keys()].map(id => ({ id, score: score(id) })).sort((a,b) => b.score - a.score || a.id.localeCompare(b.id));
  const suggestions = ranked.filter(item => !wanted || item.score > 0).slice(0,5).map(item => item.id);
  const reason = key ? `Target does not offer ${key}${selection?.variant ? ` (${selection.variant})` : ''}.` : 'Cannot determine the parent model.';
  throw new GatewayHttpError({
    status: 409, code: key ? 'delegation_model_unavailable' : 'delegation_model_required',
    message: `${reason} No prompt sent. Choose an explicit model and re-delegate with a new launchKey. ${suggestions.length ? `Candidates: ${suggestions.join(', ')}.` : 'Use fleet-list with host to inspect available models.'}`,
    details: { requested: key, variant: selection?.variant, variants, suggestions },
  });
}
