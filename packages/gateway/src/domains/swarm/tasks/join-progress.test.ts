import { expect, it } from 'vitest';
import { createGatewaySessionSource } from '../catalog/gateway-adapter.ts';
import { createGatewaySourceDataPort } from '../automation/gateway-adapter.ts';
import { projectSwarmSync } from './sources.ts';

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
  for (const [phase, expected] of [
    ['preparing_local', 'preparing'], ['uploading_local', 'uploading'], ['receiving_remote', 'receiving'],
    ['merging_changes', 'merging'], ['verifying_integrity', 'verifying_integrity'], ['waiting_peers', 'waiting_mirror'],
  ] as const) {
    const task = projectSwarmSync({ phase, localScanComplete: false, partialDirectories: ['/private-path'], syncedScopes: 0,
      totalScopes: 0, updatedAt: 100, mirrorReady: false }, { sourceInstance: 'origin', canRetry: true });
    expect(task).toMatchObject({ state: phase === 'waiting_peers' ? 'waiting' : 'running', phase: expected, updatedAt: 100 });
    expect(task.progress).toBeUndefined();
    expect(JSON.stringify(task)).not.toContain('private-path');
  }
});

it('waits for background recovery on link errors and keeps storage failures actionable', () => {
  const project = (lastError: string) => projectSwarmSync({ phase: 'waiting_peers', localScanComplete: true,
    partialDirectories: [], syncedScopes: 0, totalScopes: 1, updatedAt: 123, mirrorReady: false, lastError },
    { sourceInstance: 'self', canRetry: true });
  expect(project('sync_failed')).toMatchObject({ state: 'running', phase: 'retry_wait', actions: [] });
  expect(project('disk full')).toMatchObject({ state: 'failed', actions: ['retry'] });
});
