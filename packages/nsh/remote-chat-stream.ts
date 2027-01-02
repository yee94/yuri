import { record, remoteChatEventFrom, text, type ChatTarget, type Row, type RuntimeEvent } from './model';
import type { RemoteRuntimeEvent } from './runtime';

type Send = (path: string, method?: string, body?: unknown) => Promise<unknown>;
type Ready = { id: string; channelId: string; generation: string; readyGeneration: string };

/** Retain one upstream content lease on the Hub's existing global stream. */
export function createRemoteChatStream(target: ChatTarget, send: Send, options: { current: () => boolean; receive: (event: RuntimeEvent) => void; state: (state: 'connecting' | 'live' | 'disconnected') => void; failed: (error: unknown) => void }) {
  const { current } = options;
  let activation = 0, closed = false, pending = false, connected = false, offline = false, revoked = false;
  let lease: { id: string; channelId: string } | undefined, ready: Ready | undefined, hostGeneration = '', hostScope = target.remote?.scopeGeneration ?? '';
  const early = new Map<string, Ready>(), retiredGenerations = new Set<string>(), readyGenerations = new Set<string>();
  const addBounded = (set: Set<string>, v: string) => { set.add(v); if (set.size > 32) set.delete(set.values().next().value!); };
  const release = (id: string) => { void send(`/subscriptions/${encodeURIComponent(id)}`, 'DELETE').catch(() => { /* The Hub also releases every lease when the last authorized global stream closes. */ }); };
  const reset = () => { activation++; if (lease) release(lease.id); lease = ready = undefined; early.clear(); readyGenerations.clear(); };
  const admit = (v: Ready) => {
    if (!lease || v.id !== lease.id || v.channelId !== lease.channelId || retiredGenerations.has(v.generation) || (hostGeneration && v.generation !== hostGeneration) || readyGenerations.has(v.readyGeneration)) return;
    addBounded(readyGenerations, v.readyGeneration); ready = v; options.state('live');
  };
  function start() {
    if (closed || revoked || !connected || offline || !current() || pending || lease) return;
    const cap = activation, generation = hostGeneration; pending = true; options.state('connecting');
    void send('/subscriptions', 'POST', { directory: target.directory, sessionId: target.id }).then(res => {
      const v = record(res), id = text(v.id), channelId = text(v.channelId);
      if (!id || id.length > 512) throw new Error('Invalid remote chat subscription');
      if (closed || !current() || cap !== activation || !channelId) release(id);
      if (closed || !current() || cap !== activation) return;
      if (!channelId) throw new Error('Invalid remote chat subscription');
      lease = { id, channelId };
      const earlyValue = early.get(id); early.clear();
      if (earlyValue) admit(earlyValue);
      // The Hub confirms readiness in both the response and the live feed. Only
      // bind a response to the same known Host generation that opened the lease.
      const readyGeneration = text(v.readyGeneration);
      if (!ready && generation && generation === hostGeneration && readyGeneration) {
        admit({ id, channelId, generation, readyGeneration });
      }
    }).catch(err => { if (!closed && current() && cap === activation) { options.state('disconnected'); options.failed(err); } })
      .finally(() => { pending = false; if (cap !== activation) start(); });
  }
  const recover = () => { if (!closed && !revoked && current()) { connected = true; reset(); start(); } };
  const disconnect = () => { connected = false; reset(); options.state('disconnected'); };
  function hostStatus(host: Row) {
    if (closed || revoked || !current() || host.id !== target.remote?.hostId) return;
    const gen = text(host.generation), scope = text(host.scopeGeneration);
    if (gen && retiredGenerations.has(gen)) return;
    if (host.instanceId !== target.remote?.instanceId || (hostScope && scope !== hostScope)) { revoked = true; disconnect(); options.failed(new Error('remote_chat_scope_changed')); return; }
    if (scope) hostScope = scope;
    const prev = hostGeneration || ready?.generation, changed = !!prev && !!gen && prev !== gen;
    if (changed) addBounded(retiredGenerations, prev);
    hostGeneration = gen;
    if (host.state === 'connected' && host.available !== false) { const wasOffline = offline; offline = false; if (connected && (changed || wasOffline || (!lease && !pending))) recover(); }
    else if (host.available === false || ['unauthorized', 'incompatible', 'offline'].includes(text(host.state))) { offline = true; reset(); options.state('disconnected'); }
  }
  function receive({ payload, directory, generation }: RemoteRuntimeEvent) {
    if (closed || revoked || !current() || !connected || offline || !generation || retiredGenerations.has(generation) || (hostGeneration && hostGeneration !== generation)) return;
    const event = remoteChatEventFrom(payload, directory, target);
    if (!event) return;
    if (event.type === 'yuri:content-ready') {
      const id = text(event.body.id), channelId = text(event.body.channelId), readyGeneration = text(event.body.readyGeneration);
      if (!id || !channelId || !readyGeneration) return;
      const value = { id, channelId, readyGeneration, generation };
      if (lease) admit(value);
      else if (pending) { early.set(id, value); if (early.size > 8) early.delete(early.keys().next().value!); }
    } else if (ready?.generation === generation) options.receive(event);
  }
  return { receive, hostStatus, recover, disconnect, isRevoked: () => revoked, close() { closed = true; reset(); } };
}
