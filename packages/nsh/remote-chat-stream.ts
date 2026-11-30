import { record, remoteChatEventFrom, text, type ChatTarget, type Row, type RuntimeEvent } from './model';
import type { RemoteRuntimeEvent } from './runtime';

type Send = (path: string, method?: string, body?: unknown) => Promise<unknown>;
type Ready = { id: string; channelId: string; generation: string; readyGeneration: string };

/** Retain one upstream content lease on the Hub's existing global stream. */
export function createRemoteChatStream(target: ChatTarget, send: Send, options: {
  current: () => boolean;
  receive: (event: RuntimeEvent) => void;
  state: (state: 'connecting' | 'live' | 'disconnected') => void;
  failed: (error: unknown) => void;
}) {
  const { current } = options;
  let activation = 0, closed = false, pending = false, connected = false, offline = false;
  let lease: { id: string; channelId: string } | undefined;
  let ready: Ready | undefined, hostGeneration = '', hostScope = target.remote?.scopeGeneration ?? '', revoked = false;
  const early = new Map<string, Ready>(), retiredGenerations = new Set<string>(), readyGenerations = new Set<string>();
  function release(id: string) {
    void send(`/subscriptions/${encodeURIComponent(id)}`, 'DELETE').catch(() => {
      // The Hub also releases every lease when the last authorized global stream closes.
    });
  }
  function reset() {
    activation++;
    if (lease) release(lease.id);
    lease = undefined;
    ready = undefined;
    early.clear();
    readyGenerations.clear();
  }
  function admit(value: Ready) {
    if (!lease || value.id !== lease.id || value.channelId !== lease.channelId || retiredGenerations.has(value.generation)
      || hostGeneration && value.generation !== hostGeneration || readyGenerations.has(value.readyGeneration)) return;
    readyGenerations.add(value.readyGeneration);
    if (readyGenerations.size > 32) readyGenerations.delete(readyGenerations.values().next().value!);
    ready = value;
    options.state('live');
  }
  function start() {
    if (closed || revoked || !connected || offline || !current() || pending || lease) return;
    const captured = activation;
    pending = true;
    options.state('connecting');
    void send('/subscriptions', 'POST', { directory: target.directory, sessionId: target.id }).then(response => {
      const value = record(response), id = text(value.id), channelId = text(value.channelId);
      if (!id || id.length > 512) throw new Error('Invalid remote chat subscription');
      if (closed || !current() || captured !== activation || !channelId) release(id);
      if (closed || !current() || captured !== activation) return;
      if (!channelId) throw new Error('Invalid remote chat subscription');
      lease = { id, channelId };
      const valueBeforeAck = early.get(id);
      early.clear();
      if (valueBeforeAck) admit(valueBeforeAck);
    }).catch(error => {
      if (closed || !current() || captured !== activation) return;
      options.state('disconnected');
      options.failed(error);
    }).finally(() => {
      pending = false;
      if (captured !== activation) start();
    });
  }
  function recover() {
    if (closed || revoked || !current()) return;
    connected = true;
    reset();
    start();
  }
  function disconnect() {
    connected = false;
    reset();
    options.state('disconnected');
  }
  function hostStatus(host: Row) {
    if (closed || revoked || !current()) return;
    if (host.id !== target.remote?.hostId) return;
    const generation = text(host.generation), scope = text(host.scopeGeneration);
    if (generation && retiredGenerations.has(generation)) return;
    if (host.instanceId !== target.remote?.instanceId || hostScope && scope !== hostScope) {
      revoked = true;
      disconnect();
      options.failed(new Error('remote_chat_scope_changed'));
      return;
    }
    if (scope) hostScope = scope;
    const previous = hostGeneration || ready?.generation;
    const changed = !!previous && !!generation && previous !== generation;
    if (changed) {
      retiredGenerations.add(previous);
      if (retiredGenerations.size > 32) retiredGenerations.delete(retiredGenerations.values().next().value!);
    }
    hostGeneration = generation;
    if (host.state === 'connected' && host.available !== false) {
      const wasOffline = offline;
      offline = false;
      if (connected && (changed || wasOffline || !lease && !pending)) recover();
    } else if (host.available === false || ['unauthorized', 'incompatible', 'offline'].includes(text(host.state))) {
      offline = true;
      reset();
      options.state('disconnected');
    }
  }
  function receive({ payload, directory, generation }: RemoteRuntimeEvent) {
    if (closed || revoked || !current() || !connected || offline || !generation || retiredGenerations.has(generation) || hostGeneration && hostGeneration !== generation) return;
    const event = remoteChatEventFrom(payload, directory, target);
    if (!event) return;
    if (event.type === 'yuri:content-ready') {
      const id = text(event.body.id), channelId = text(event.body.channelId), readyGeneration = text(event.body.readyGeneration);
      if (!id || !channelId || !readyGeneration) return;
      const value = { id, channelId, readyGeneration, generation };
      if (lease) admit(value);
      else if (pending) {
        early.set(id, value);
        if (early.size > 8) early.delete(early.keys().next().value!);
      }
    } else if (ready?.generation === generation) options.receive(event);
  }
  return { receive, hostStatus, recover, disconnect, isRevoked: () => revoked, close() { closed = true; reset(); } };
}
