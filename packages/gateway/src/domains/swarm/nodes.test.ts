import { expect, it, vi } from 'vitest';
import { createNodes } from './nodes.ts';
import type { Network, Offer } from './contracts.ts';

it('updates each selected instance once, reports offline nodes and keeps the other results', async () => {
  const self = { issuerId:'i', networkId:'n', accountId:'a', appId:'yuri', deviceId:'owner', instanceId:'local' };
  const node = (deviceId:string) => ({ deviceId, instanceId: `inst-${deviceId}` });
  const offers: Offer[] = ['b','c','d'].map(id => ({ ...node(id), id, service:'node-update', revision:'1', expiresAt:Date.now()+60000, metadata:{} }));
  const start = vi.fn(async () => ({status:'checking'}));
  const get = vi.fn(async () => ({ supported:true, currentVersion:'1.0.0', channel:'stable', update:{version:'1.1.0',planId:'from-target'}, operation:null }));
  let inbound!: Parameters<Network['publish']>[2];
  const network: Network = { self, publish: (_,__,handle) => { inbound = handle; return () => {}; }, list: () => offers,
    async request([target], req) {
      if(target!.deviceId === 'c') return new Response(null,{status:403});
      if(target!.deviceId === 'd') throw new Error('lost after sending');
      return inbound(req,{principal:self, signal:req.signal});
    } };
  const nodes = createNodes(network, {get,start});
  const send = async (op:string, targets:unknown[]) => {
    const req = new Request(`http://local/api/yuri/swarm/nodes/${op}`, {method:'POST', headers:{'content-type':'application/json'},body:JSON.stringify({targets})});
    return nodes.handle(req,{principal:self,signal:req.signal});
  };
  const targets = [node('b'),node('b'),node('c'),node('d'),node('e'),{...node('b'),instanceId:'stale'}];
  expect((await send('check',targets)).status).toBe(200);
  expect(start).not.toHaveBeenCalled();
  const result = await (await send('update',targets)).json();
  expect(result.nodes.map((n:{state:string})=>n.state)).toEqual(['accepted','denied','unknown','offline','offline']);
  expect(start).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledWith({planId:'from-target', version:'1.1.0',channel:'stable'});
  expect((await send('update',[self])).status).toBe(400);
  expect((await send('update',[])).status).toBe(400);
  expect((await inbound(new Request('http://local/api/yuri/swarm/nodes/update',{method:'POST'}),{principal:self,signal:new AbortController().signal})).status).toBe(404);
  nodes.close();
});
