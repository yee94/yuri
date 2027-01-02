import { expect, it } from 'vitest';
import { createRuntimeModels } from './runtime-models.ts';
import { createModelSources } from './model-sources.ts';
import { createConfigService } from '../config/service.ts';
import { GatewayRouter } from '../../core/router.ts';
import { Effect } from 'effect';
import type { Network, Handler, Offer } from './contracts.ts';

it('uses Yuri declarations and plugin transforms without reading native provider discovery', async () => {
  const source = createModelSources(() => ({plugins: { demo: {package:'demo'} },providers:{}}), async () => ({
    setup(ctx) {
      ctx.provider.transform(editor => editor.add({info:{id:'test'},models:[{id:'one',providerID:'test'}]}));
    },
  }));
  try {
    const snapshot = await source.read();
    expect(snapshot.providers).toEqual([{id:'test'}]);
    expect(snapshot.models).toEqual([{id:'one',providerID:'test'}]);
  } finally { source.close(); }
});

it('shares model discovery and streams a selection through the owning runtime without publishing its credentials', async () => {
  const handlers = new Map<string, Handler>();
  let reads = 0;
  const node = (id: string): Network => ({
    self: { instanceId: id, deviceId: id, issuerId: 'i', accountId: 'a', networkId: 'n', appId: 'yuri' },
    list: service => [...handlers.keys()].map(key => ({ service, id: key, revision: '1', instanceId: key, deviceId: key, expiresAt: Date.now()+60000, metadata: {} })),
    publish(_, __, handler) { handlers.set(id, handler); return () => { handlers.delete(id); }; },
    async request(eligible: readonly Offer[], req) {
      if (req.method === 'GET') reads++;
      const res = await handlers.get(eligible[0]!.instanceId)!(req, { principal: this.self, signal: req.signal });
      if (req.method === 'GET') expect(await res.clone().text()).not.toMatch(/private|headers|baseURL|apiKey/);
      return res;
    },
  });
  const control = new AbortController();
  const pkg = '@opencode/ai/providers/openai-compatible';
  const providers = [{ id: 'demo', package: pkg, settings: { baseURL: 'https://private.example/v1', apiKey: 'private' } }];
  const models = [{ providerID: 'demo', id: 'first', modelID: 'wire', name: 'First', package: pkg, headers: { Authorization: 'Bearer private' } }];
  let calls = 0;
  const a = createRuntimeModels(node('a'), control.signal, async () => ({models,providers}), () => {}, async req => {
    calls++;
    expect(req.url).toBe('https://private.example/v1/chat/completions');
    expect(req.headers.get('authorization')).toBe('Bearer private');
    expect(await req.json()).toEqual({ model: 'wire', stream: true });
    return new Response('data: ok\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  let projected: Record<string, unknown> = {};
  let discoveries = 0;
  const b = createRuntimeModels(node('b'), control.signal, async () => { discoveries++; return { models:[],providers:[] }; }, next => { projected = next; });
  try {
    const result = await Promise.all(Array.from({ length: 50 }, () => b.catalog()));
    expect(reads).toBe(1);
    expect(discoveries).toBe(1);
    expect(result[0]?.providers[0]?.id).toBe('demo');
    expect(projected.demo).toBeDefined();
    expect(JSON.stringify(projected)).not.toContain('private');
    expect((await b.connected()).connected).toEqual(['demo']);
    expect([...(await b.fleet()).keys()]).toEqual(['demo/first']);
    const router = new GatewayRouter();
    let upstream = 0;
    const config = createConfigService({
      config:{dataDir:'/tmp',runtime:'test'} as never, settings:{} as never,
      runtimeRequest:async () => { upstream++; return Response.json({data:[{id:'poe'}]}); },
    });
    config.setRuntimeModels(b);
    config.register(router);
    for (const directory of ['wsref_0123456789abcdef','/unmounted/local/project','']) {
      const res = await Effect.runPromise(router.handle(new Request(`http://gateway.test/api/config/catalog/providers?directory=${encodeURIComponent(directory)}`)));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({schemaVersion:1,providers:result[0]?.providers});
    }
    expect(upstream).toBe(0);
    const reply = await b.forward('demo', '/chat/completions', { method: 'POST', body: JSON.stringify({model:'first',stream:true}) });
    expect(await reply.text()).toBe('data: ok\n\n');
    expect((await b.forward('demo', '/other', { method: 'POST', body: '{}' })).ok).toBe(false);
    expect(calls).toBe(1);
    expect((await b.forward('demo', '/chat/completions', {method:'POST',body:JSON.stringify({model:'unknown'})})).status).toBe(403);
    expect(calls).toBe(1);
    a.close();
    expect((await b.catalog()).providers).toEqual([]);
    expect(projected).toEqual({});
  } finally { b.close(); a.close(); }
});
