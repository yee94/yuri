import { isRecord } from '../../core/values.ts';
import type { Network, Offer } from './contracts.ts';
import type { ProviderTransport } from './provider/types.ts';
import { projectConnectedModels } from '../llm/catalog.ts';

type Row = Record<string, unknown>;
type Provider = Row & { id: string; models: Record<string, Row> };
type Runtime = () => Promise<{providers:Row[];models:Row[];partial?:boolean}>;
type Projection = (providers: Row) => void;
const protocols = new Map([
  ['@opencode/ai/providers/openai-compatible', '/chat/completions'],
  ['@opencode/ai/providers/openai-compatible/responses', '/responses'],
  ['@opencode/ai/providers/anthropic-compatible', '/messages'],
]);
const identifier = (v: unknown): v is string => typeof v === 'string' && /^[\w%./@:+-]{1,256}$/.test(v) &&
  !['__proto__', 'prototype', 'constructor', '.', '..'].includes(v);
const bridgePrefix = 'swarm-model-';
const bridgeId = (id: string) => bridgePrefix + Buffer.from(id).toString('base64url');


// Only transfer display metadata. Runtime settings, headers, URLs and credentials stay on the owner.
function descriptor(row: Row): Row {
  const out: Row = {};
  for (const k of ['name','family','type','status','enabled']) {
    if (typeof row[k] === 'string' || typeof row[k] === 'boolean') out[k] = row[k];
  }
  for (const key of ['limit', 'time', 'cost']) {
    const values = row[key];
    if (isRecord(values)) out[key] = Object.fromEntries(Object.entries(values).filter(([,n]) => Number.isFinite(n)));
  }
  if (isRecord(row.capabilities)) {
    out.capabilities = Object.fromEntries(Object.entries(row.capabilities).filter(([,v]) => typeof v === 'boolean' ||
      (Array.isArray(v) && v.every(x => typeof x === 'string')) || (isRecord(v) && Object.values(v).every(x => typeof x === 'boolean'))));
  }
  if (Array.isArray(row.variants)) out.variants = row.variants.filter(isRecord).filter(v => identifier(v.id)).map(v => ({ id: v.id }));
  return out;
}

function runtimeRoute(provider: Row, model: Row) {
  const settings = { ...(isRecord(provider.settings) ? provider.settings : {}), ...(isRecord(model.settings) ? model.settings : {}) };
  const pkg = model.package ?? provider.package;
  if (typeof pkg !== 'string' || !protocols.has(pkg) || typeof settings.baseURL !== 'string') return;
  const base = URL.parse(settings.baseURL);
  if (!base || !['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) return;
  const headers = new Headers({ 'content-type': 'application/json' });
  for (const source of [provider.headers, model.headers]) {
    if (isRecord(source)) for (const [k,v] of Object.entries(source)) {
      if (typeof v === 'string' && !/^(host|content-length|connection|transfer-encoding|cookie|proxy-authorization)$/i.test(k)) headers.set(k,v);
    }
  }
  const key = typeof settings.apiKey === 'string' ? settings.apiKey : undefined;
  if (key && !headers.has('authorization') && !headers.has('x-api-key')) {
    if (protocols.get(pkg) === '/messages') headers.set('x-api-key',key);
    else headers.set('authorization',`Bearer ${key}`);
  }
  return { pkg, headers, target: base.href.replace(/\/$/,'') + protocols.get(pkg) };
}

export type RuntimeModels = ReturnType<typeof createRuntimeModels>;

export function createRuntimeModels(network: Network, signal: AbortSignal, runtime: Runtime, project: Projection,
  send: (req: Request) => Promise<Response> = req => fetch(req)) {
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, signal]);
  let routes = new Map<string, Offer>();
  let lastHealthy = new Map<string, Provider[]>();
  let lastProjection = '{}';
  let cache: { key: string; until: number; data: Promise<{ lists: Provider[][]; partial: boolean }> } | undefined;
  const readInventory = async () => {
    const {providers, models, partial} = await runtime();
    const sources = new Map(providers.map(p => [p.id, p]));
    const list = new Map<string, Provider>();
    const bindings = new Map<string, { url: string; headers: Headers; wire: string; path: string }>();
    for (const m of models) {
      const id = m.providerID;
      const p = sources.get(id);
      if (!p || !identifier(id) || id.includes('/') || !identifier(m.id) || m.enabled === false) continue;
      const route = runtimeRoute(p,m);
      if (!route && !p.configured) continue;
      const item: Provider = list.get(id) ?? { id, name: typeof p.name === 'string' ? p.name : id, models: {} };
      item.models[m.id] = { ...descriptor(m), id: m.id, providerID: id, package: route?.pkg ?? p.package };
      list.set(id,item);
      if (!route) continue;
      bindings.set(`${id}\0${m.id}`, { url: route.target, headers: route.headers, wire: typeof m.modelID === 'string' ? m.modelID : m.id, path: protocols.get(route.pkg)! });
    }
    return { providers: [...list.values()], bindings, partial, configured: new Set(providers.filter(p => p.configured).map(p => p.id)) };
  };
  let reading: ReturnType<typeof readInventory> | undefined;
  function inventory() {
    reading ??= readInventory().finally(() => { reading = undefined; });
    return reading;
  }
  const unpublish = network.publish('models', { version: 1 }, async (request,caller) => {
    const url = new URL(request.url);
    if (lifetime.aborted) return new Response(null,{status:410});
    if (request.method === 'GET' && url.pathname === '/catalog') {
      const local = await inventory();
      return Response.json(local.providers.filter(p => !local.configured.has(p.id)), {headers:local.partial ? {'x-yuri-partial':'1'} : {}});
    }
    if (request.method !== 'POST' || ![...protocols.values()].includes(url.pathname)) return new Response(null,{status:404});
    const input: unknown = await request.json().catch(() => null);
    const id = url.searchParams.get('provider');
    if (!identifier(id) || !isRecord(input) || !identifier(input.model)) return new Response(null,{status:400});
    const binding = (await inventory()).bindings.get(`${id}\0${input.model}`);
    if (!binding || binding.path !== url.pathname) return new Response(null,{status:403});
    if (binding.path === '/messages') binding.headers.set('anthropic-version','2023-06-01');
    const response = await send(new Request(binding.url, { method:'POST', redirect:'error', headers: binding.headers,
      signal: AbortSignal.any([lifetime,caller.signal]), body: JSON.stringify({...input, model:binding.wire}) }));
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return Response.json({error:'provider_request_failed'},{status:response.status});
    }
    return new Response(response.body,{status:response.status,headers:{'content-type':response.headers.get('content-type') ?? 'application/json'}});
  });

  const peers = () => [...new Map(network.list('models').filter(o => o.instanceId !== network.self.instanceId && o.expiresAt > Date.now())
    .map(o => [o.instanceId,o])).values()].sort((a,b) => a.instanceId.localeCompare(b.instanceId));
  const keyOf = (offers: Offer[]) => JSON.stringify(offers.map(o => [o.deviceId,o.instanceId,o.id,o.revision]));
  async function load(offers: Offer[]) {
    let partial = false;
    const lists = await Promise.all(offers.map(async offer => {
      try {
        const res = await network.request([offer],new Request('http://swarm.local/catalog',{signal:AbortSignal.any([lifetime,AbortSignal.timeout(12000)])}));
        if (!res.ok) { await res.body?.cancel(); throw new Error('catalog unavailable'); }
        const values: unknown = await res.json();
        if (!Array.isArray(values) || values.length > 512) throw new Error('invalid catalog');
        if (res.headers.get('x-yuri-partial') === '1') partial = true;
        const list: Provider[] = [];
        for (const row of values) {
          if (!isRecord(row) || !identifier(row.id) || row.id.includes('/') || !isRecord(row.models)) continue;
          const models: Record<string,Row> = {};
          for (const [id,m] of Object.entries(row.models)) {
            if (identifier(id) && isRecord(m) && typeof m.package === 'string' && protocols.has(m.package)) {
              models[id] = { ...descriptor(m), id, providerID: row.id, package: m.package };
            }
          }
          if (/\{(?:env|file):/i.test(JSON.stringify([models,row.name]))) { partial = true; continue; }
          if (Object.keys(models).length) list.push({ id: row.id, name: typeof row.name === 'string' ? row.name : row.id, models });
        }
        return list;
      } catch { partial = true; return lastHealthy.get(keyOf([offer])) ?? []; }
    }));
    return { lists, partial };
  }
  async function discover() {
    const offers = peers();
    const key = keyOf(offers);
    if (!cache || cache.key !== key || cache.until <= Date.now()) {
      const entry = { key, until: Infinity, data: load(offers) };
      cache = entry;
      void entry.data.then(result => { entry.until = Date.now() + (result.partial ? 1000 : 30000); });
    }
    const current = cache;
    const [{ lists, partial },local] = await Promise.all([current.data,inventory()]);
    if (lifetime.aborted || current !== cache || keyOf(peers()) !== key) throw new Error('stale workspace catalog');
    if (!partial) lastHealthy = new Map(offers.map((offer,i) => [keyOf([offer]),lists[i]!]));
    const merged = new Map(local.providers.map(p => [p.id,p]));
    const next: Record<string,unknown> = {};
    const targets = new Map<string,Offer>();
    lists.forEach((list,index) => {
      for (const p of list) {
        if (local.configured.has(p.id)) continue;
        const item = merged.get(p.id) ?? {...p,models:{}};
        for (const [id,model] of Object.entries(p.models)) {
          if (Object.hasOwn(item.models,id)) continue;
          item.models[id] = model;
          targets.set(`${p.id}\0${id}`, offers[index]!);
        }
        merged.set(p.id,item);
      }
    });
    for (const p of merged.values()) {
      const configured = local.configured.has(p.id);
      const models = Object.fromEntries(Object.entries(p.models)
        .filter(([id]) => configured || targets.has(`${p.id}\0${id}`))
        .map(([id,m]) => [id,{name:m.name,package:m.package,limit:m.limit,capabilities:m.capabilities}]));
      if (!Object.keys(models).length) continue;
      const route = configured ? encodeURIComponent(p.id) : bridgeId(p.id);
      next[p.id] = {name:p.name,package:'@opencode/ai/providers/openai-compatible',
        settings:{baseURL:`{env:YURI_PROVIDER_BRIDGE_URL}/provider/${route}`},
        headers:{'x-yuri-bridge-token':'{env:YURI_PROVIDER_BRIDGE_TOKEN}'},models};
    }
    const serialized = JSON.stringify(next);
    if (serialized !== lastProjection) { project(next); lastProjection = serialized; }
    routes = targets;
    const providers = [...merged.values()].sort((a,b) => a.id.localeCompare(b.id));
    for (const p of providers) p.models = Object.fromEntries(Object.entries(p.models).sort(([a],[b]) => a.localeCompare(b)));
    return { providers, partial: partial || local.partial === true };
  }
  let discovering: ReturnType<typeof discover> | undefined;
  function catalog() {
    discovering ??= discover().finally(() => { discovering = undefined; });
    return discovering;
  }
  async function connected(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { providers } = await catalog();
    signal?.throwIfAborted();
    return projectConnectedModels({providers,models:providers.flatMap(p => Object.values(p.models))});
  }
  async function fleet(signal?: AbortSignal) {
    const { providers } = await catalog();
    signal?.throwIfAborted();
    const entries = new Map<string,string[]>();
    for (const p of providers) for (const [id,m] of Object.entries(p.models)) {
      entries.set(`${p.id}/${id}`,Array.isArray(m.variants) ? m.variants.map(v => v.id) : []);
    }
    return entries;
  }
  async function forward(id:string, path:string, init:RequestInit) {
    const endpoint = path.split('?')[0]!;
    if (lifetime.aborted || init.method !== 'POST' || ![...protocols.values()].includes(endpoint)) return new Response(null,{status:403});
    const body = await new Response(init.body).text();
    const model = JSON.parse(body).model;
    if (!identifier(model)) return new Response(null,{status:400});
    const target = routes.get(`${id}\0${model}`);
    if (!target) return new Response(null,{status:403});
    const offer = peers().find(o => o.deviceId === target.deviceId && o.instanceId === target.instanceId);
    if (!offer) return new Response(null,{status:503});
    return network.request([offer],new Request(`http://swarm.local${endpoint}?provider=${encodeURIComponent(id)}`,{
      method:'POST',headers:{'content-type':'application/json'},body,signal:init.signal ? AbortSignal.any([lifetime,init.signal]) : lifetime,
    }));
  }
  return { catalog, connected, fleet, forward, close() {
    if (stop.signal.aborted) return;
    stop.abort(); unpublish(); cache = undefined; routes.clear(); lastHealthy.clear(); if (lastProjection !== '{}') project({});
  } };
}

export function withRuntimeModels(base:ProviderTransport, active:()=>RuntimeModels | undefined):ProviderTransport {
  return { ...base,
    hasBinding: async id => id.startsWith(bridgePrefix) ? !!active() : base.hasBinding(id),
    relativePathForUrl: async (id,url) => id.startsWith(bridgePrefix) || !base.relativePathForUrl ? new URL(url).pathname : base.relativePathForUrl(id,url),
    async fetch(id,path,init) {
      if (!id.startsWith(bridgePrefix)) return base.fetch(id,path,init);
      const service = active();
      return service ? service.forward(Buffer.from(id.slice(bridgePrefix.length),'base64url').toString(),path,init ?? {}) : new Response(null,{status:503});
    },
  };
}
