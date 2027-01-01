import { expect, it } from 'vitest';
import { createGatewaySessionSource } from '../catalog/gateway-adapter.ts';
import { createGatewaySourceDataPort } from '../automation/gateway-adapter.ts';
import { projectSwarmSync } from './sources.ts';
import type { SwarmSyncStatusResponse } from '../monitor/types.ts';

it('holds both full-history scans behind local recovery without treating a failed recovery as an empty catalog', async () => {
  let calls = 0;
  const upstream = { apiBaseUrl: () => null, fetch: (async () => {
    calls++;
    return Response.json({ data: [], cursor: { next: null } });
  }) as typeof fetch };
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  let failed = false;
  const beforeHistoryScan = async () => { await ready; if (failed) throw new Error('incomplete'); };
  const catalog = createGatewaySessionSource({ upstream, beforeHistoryScan });
  const history = createGatewaySourceDataPort({ upstream, beforeHistoryScan });
  const scan = () => [catalog.listSessionsPage!({ limit: 100 }), history.listSourceSessionsPage!({ limit: 100 })];
  const first = scan();
  await Promise.resolve();
  expect(calls).toBe(0);
  release();
  await Promise.all(first);
  expect(calls).toBe(2);
  failed = true;
  expect((await Promise.allSettled(scan())).map(r => r.status)).toEqual(['rejected', 'rejected']);
  expect(calls).toBe(2);
});

it('reports actual join phases without exposing source directories or inventing total progress', () => {
  const sync: SwarmSyncStatusResponse = { state: 'idle', paused: false, allowRelayTransit: false,
    mirrorReady: false, scopes: [], missingSources: [], hosted: { enabled: false, confirmed: false, hostedScopes: [] } };
  for (const [phase, expected] of [
    ['preparing_local', 'preparing'], ['uploading_local', 'uploading'], ['receiving_remote', 'receiving'],
    ['merging_changes', 'merging'], ['verifying_integrity', 'verifying_integrity'], ['waiting_peers', 'waiting_mirror'],
  ] as const) {
    const task = projectSwarmSync(sync, { sourceInstance: 'origin', now: () => 500,
      join: { phase, localScanComplete: false, partialDirectories: ['/private-path'], syncedScopes: 0,
        totalScopes: 0, updatedAt: 100, mirrorReady: false } });
    expect(task).toMatchObject({ state: phase === 'waiting_peers' ? 'waiting' : 'running', phase: expected, updatedAt: 100 });
    expect(task.progress).toBeUndefined();
    expect(JSON.stringify(task)).not.toContain('private-path');
  }
});
