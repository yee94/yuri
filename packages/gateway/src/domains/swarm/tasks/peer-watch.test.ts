import { expect, it } from 'vitest';
import type { Network, Offer } from '../contracts.ts';
import { createPeerWatches } from './peer-watch.ts';

it('shares one stream per running source, handles fragmented frames and stops after removal', async () => {
  let calls = 0;
  let cancelled = false;
  let send!: (chunk: string) => void;
  const offer: Offer = { id: '1', instanceId: 'b', service: 'catalog', deviceId: 'B', revision: '1', metadata: {}, expiresAt: 0 };
  const network: Network = {
    self: { issuerId: 'i', accountId: 'a', networkId: 'n', appId: 'yuri', instanceId: 'a', deviceId: 'A' },
    list: () => [offer], publish: () => () => {},
    async request(eligible, request) {
      expect(eligible).toEqual([offer]);
      expect(request.url.endsWith('/watch?scope=tasks')).toBe(true);
      calls++;
      return new Response(new ReadableStream({
        start(controller) { send = text => controller.enqueue(new TextEncoder().encode(text)); },
        cancel() { cancelled = true; },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
  };
  const changed: string[] = [];
  const watches = createPeerWatches(network, instance => changed.push(instance));
  const active = new Map([['b', offer]]);
  watches.reconcile(active);
  watches.reconcile(active);
  expect(calls).toBe(1);
  send('event: changed\ndata: {}\n\nevent: yuri:tasks-');
  send('changed\ndata: {}\n\n');
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(changed).toEqual(['b']);
  watches.reconcile(new Map());
  expect(cancelled).toBe(true);
  watches.close();
});
