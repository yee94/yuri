import type { ConsumerKind, MemoryBackfillDays, MemoryModel, SwarmContext } from './contracts.ts';
import { parseModelRef, isBlockedProviderId } from '../../llm/catalog.ts';

export const memoryScope = 'swarm.knowledge.policy';
export const memoryKey = 'automatic';
export const modelKey = 'model';
export const DAY_MS = 24 * 60 * 60 * 1000;

const VALID_BACKFILL_DAYS = new Set<MemoryBackfillDays>([0, 7, 30, 90, 180, 'all']);

export function isValidBackfillDays(value: unknown): value is MemoryBackfillDays {
  return (typeof value === 'number' || value === 'all') && VALID_BACKFILL_DAYS.has(value as MemoryBackfillDays);
}

export function computeBackfillWindowStart(cutoffAt: number, days: Exclude<MemoryBackfillDays, 0>): number | null {
  if (days === 'all') return null;
  return cutoffAt - days * DAY_MS;
}

export function memoryModel(value: unknown): MemoryModel | null {
  if (!value || typeof value !== 'object' || !('providerID' in value && 'modelID' in value)) return null;
  const model = parseModelRef(null, value.providerID, value.modelID);
  return model && !isBlockedProviderId(model.providerID) ? model : null;
}

export function selectedModel(context: SwarmContext): MemoryModel | null {
  const values = context.replica.get(memoryScope, modelKey);
  if (!values.length || (values.length === 1 && values[0] === null)) return null;
  if (new Set(values).size > 1) throw new Error('model_conflict');
  const model = memoryModel(JSON.parse(values[0] ?? 'null'));
  if (!model) throw new Error('invalid_model');
  return model;
}
export const recordsMemory = (consumer: ConsumerKind) => consumer === 'memory' || consumer === 'matter' || consumer === 'summary';

// A conflicting disable wins until a device observes and replaces every head.
export function memoryPolicy(context: SwarmContext) {
  const values = context.replica.get(memoryScope, memoryKey);
  if (!values.length) return { configured: false, enabled: false, since: Infinity };
  let since = 0;
  for (const value of values) {
    if (!value || !/^on:\d+$/.test(value)) return { configured: true, enabled: false, since: Infinity };
    since = Math.max(since, Number(value.slice(3)));
  }
  return { configured: true, enabled: true, since };
}
