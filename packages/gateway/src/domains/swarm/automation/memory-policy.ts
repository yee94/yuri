import type { ConsumerKind, SwarmContext } from './contracts.ts';

export const memoryScope = 'swarm.knowledge.policy';
export const memoryKey = 'automatic';
export const recordsMemory = (consumer: ConsumerKind) => consumer === 'memory' || consumer === 'matter' || consumer === 'summary';

// A conflicting disable wins until a device observes and replaces every head.
export function memoryPolicy(context: SwarmContext) {
  const values = context.replica.get(memoryScope, memoryKey);
  let since = 0;
  for (const value of values) {
    if (!value || !/^on:\d+$/.test(value)) return { enabled: false, since: Infinity };
    since = Math.max(since, Number(value.slice(3)));
  }
  return { enabled: true, since };
}
