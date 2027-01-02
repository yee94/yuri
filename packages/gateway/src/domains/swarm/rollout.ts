export function swarmRollout(env: Record<string, string | undefined>) {
  const mode = env.YURI_SWARM_ROUTING_MODE;
  return {
    routingMode: mode === 'off' || mode === 'adaptive' ? mode : 'observe',
    multiSource: env.YURI_SWARM_MULTI_SOURCE !== '0',
  } as const;
}
