import { beforeEach, expect, it, vi } from 'vitest';
import { bindRemoteRawRequest, bindRemoteRequest, observeRemoteCatalog, observeRemoteEvents } from './runtime';
import type { RuntimeScope } from './runtime-scope';

const h = vi.hoisted(() => ({ call: vi.fn(), listeners: new Map<string, Set<(value: unknown) => void>>() }));
vi.mock('nsh', () => ({ host: { available: () => true, call: h.call, on: (name: string, callback: (value: unknown) => void) => {
  const listeners = h.listeners.get(name) ?? new Set();
  h.listeners.set(name, listeners);
  listeners.add(callback);
  return () => listeners.delete(callback);
} } }));
const scope = Object.freeze({ hostID: 'native-hub', lease: 'lease-1' });
const target = Object.freeze({ hubId: 'hub', hostId: 'host', instanceId: 'instance', scopeGeneration: 'scope-1' });
function emit(name: string, value: unknown) {
  for (const listener of h.listeners.get(name) ?? []) listener(value);
}
beforeEach(() => { h.call.mockReset().mockResolvedValue({ status: 200, body: { ok: true } }); });

it('captures the Hub lease and target independently of mutable caller data', async () => {
  const lease = { ...scope }, destination = { ...target };
  const request = bindRemoteRequest(lease, destination);
  lease.lease = 'replaced'; destination.instanceId = 'replaced'; destination.scopeGeneration = 'scope-2';
  expect(await request('/api/session?directory=%2Fremote', 'post', { title: 'example' })).toEqual({ ok: true });
  expect(h.call).toHaveBeenCalledExactlyOnceWith('runtime.remoteRequest', {
    expectedHost: scope, remoteTarget: target, path: '/api/session?directory=%2Fremote', method: 'POST', body: { title: 'example' },
  });
});

it('preserves remote errors and never falls back to a Hub request', async () => {
  await expect(bindRemoteRawRequest(null, target)('/api/session')).rejects.toThrow('scope_required');
  expect(h.call).not.toHaveBeenCalled();
  h.call.mockResolvedValueOnce({ status: 409, body: { code: 'remote_instance_mismatch' } });
  await expect(bindRemoteRequest(scope, target)('/api/session')).rejects.toMatchObject({ status: 409, code: 'remote_instance_mismatch' });
  h.call.mockRejectedValueOnce(new Error('unsupported'));
  await expect(bindRemoteRequest(scope, target)('/api/session', 'POST')).rejects.toThrow('unsupported');
  expect(h.call.mock.calls.map(([name]) => name)).toEqual(['runtime.remoteRequest', 'runtime.remoteRequest']);
});

it('coalesces concurrent safe remote GET reads on the same host scope and target', async () => {
  let resolveFlight!: (v: unknown) => void;
  h.call.mockImplementationOnce(() => new Promise(resolve => { resolveFlight = resolve; }));
  const send = bindRemoteRequest(scope, target);
  const a = send('/summaries');
  const b = send('/summaries');
  expect(h.call).toHaveBeenCalledTimes(1);
  resolveFlight({ status: 200, body: { hostId: 'host', stale: false } });
  expect(await Promise.all([a, b])).toEqual([
    { hostId: 'host', stale: false },
    { hostId: 'host', stale: false },
  ]);
});

it('shares an authorized Hub feed and drops unrelated, stale-lease and disconnected events', async () => {
  const onEvent = vi.fn(), onConnected = vi.fn(), onDisconnected = vi.fn(), other = vi.fn();
  h.call.mockImplementation(async (command: string) => command === 'runtime.request' ? { status: 200, body: {
    supported: true, hubId: 'hub', hosts: [
      { id: 'host', instanceId: 'instance', scopeGeneration: 'scope-1', generation: 'wire-1' },
      { id: 'other', instanceId: 'instance', scopeGeneration: 'scope-1', generation: 'wire-2' },
    ],
  } } : true);
  const dispose = observeRemoteEvents(scope, target, { onEvent, onConnected, onDisconnected });
  const disposeOther = observeRemoteEvents(scope, { ...target, hostId: 'other' }, { onEvent: other });
  try {
    expect(h.call).toHaveBeenCalledTimes(1);
    const [command, start] = h.call.mock.calls[0]!;
    expect(command).toBe('runtime.stream');
    expect(start).toMatchObject({ path: '/api/global/event', expectedHost: scope });
    const envelope = { key: start.key, expectedHost: scope };
    const data = JSON.stringify({ directory: 'global', payload: { type: 'yuri:host-event', properties: {
      hubId: 'hub', hostId: 'host', generation: 'wire-1', directory: '/remote', payload: { type: 'message.updated' },
    } } });
    emit('runtime.event', { ...envelope, data });
    emit('runtime.event', { ...envelope, type: 'reconnected' });
    await vi.waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
    emit('runtime.event', { ...envelope, data, expectedHost: { ...scope, lease: 'old' } });
    emit('runtime.event', { ...envelope, data });
    emit('runtime.disconnected', { ...envelope, reason: 'unauthorized' });
    emit('runtime.event', { ...envelope, data });
    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(onDisconnected).toHaveBeenCalledExactlyOnceWith('unauthorized');
    expect(onEvent).toHaveBeenCalledExactlyOnceWith({ generation: 'wire-1', directory: '/remote', payload: { type: 'message.updated' } });
    expect(other).not.toHaveBeenCalled();
    dispose();
    expect(h.call).toHaveBeenCalledTimes(2);
  } finally {
    dispose(); disposeOther();
  }
  await vi.waitFor(() => expect(h.call).toHaveBeenLastCalledWith('runtime.stop', { key: expect.stringMatching(/^remote-global:/), expectedHost: scope }));
});

it('observes project availability before opening a session and shares the feed with chat', async () => {
  const invalidate = vi.fn(), received = vi.fn();
  h.call.mockImplementation(async (command: string) => command === 'runtime.request' ? { status: 200, body: {
    supported: true, hubId: 'hub', hosts: [{ id: 'host', state: 'idle', instanceId: 'instance', scopeGeneration: 'scope-1' }],
  } } : true);
  const disposeCatalog = observeRemoteCatalog(scope, 'hub', invalidate);
  const envelope = { key: h.call.mock.calls[0]![1].key, expectedHost: scope };
  const update = (type: string, properties: Record<string, unknown>, hubId = 'hub') => emit('runtime.event', {
    ...envelope, data: JSON.stringify({ payload: { type, properties: { hubId, hostId: 'host', ...properties } } }),
  });
  let disposeChat: (() => void) | undefined;
  try {
    emit('runtime.event', { ...envelope, type: 'reconnected' });
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalledOnce());
    const online = { id: 'host', state: 'connected', instanceId: 'instance', scopeGeneration: 'scope-1', generation: 'wire-1' };
    update('yuri:host-status', { host: online }, 'another-hub');
    expect(invalidate).toHaveBeenCalledOnce();
    update('yuri:host-status', { host: online });
    expect(invalidate).toHaveBeenCalledTimes(2);
    const connected = vi.fn();
    disposeChat = observeRemoteEvents(scope, target, { onEvent: received, onConnected: connected });
    await vi.waitFor(() => expect(connected).toHaveBeenCalledOnce());
    expect(h.call.mock.calls.filter(([name]) => name === 'runtime.stream')).toHaveLength(1);
    update('yuri:host-event', { generation: 'wire-1', payload: { type: 'message.updated' } });
    update('yuri:host-event', { generation: 'old-wire', payload: { type: 'session.updated.1' } });
    expect(invalidate).toHaveBeenCalledTimes(2);
    update('yuri:host-event', { generation: 'wire-1', payload: { type: 'session.updated.1' } });
    expect(invalidate).toHaveBeenCalledTimes(3);
    disposeCatalog();
    update('yuri:host-event', { generation: 'wire-1', payload: { type: 'session.deleted' } });
    expect(invalidate).toHaveBeenCalledTimes(3);
    expect(received).toHaveBeenCalledTimes(3);
    expect(h.call.mock.calls.some(([name]) => name === 'runtime.stop')).toBe(false);
  } finally {
    disposeCatalog(); disposeChat?.();
  }
  await vi.waitFor(() => expect(h.call).toHaveBeenLastCalledWith('runtime.stop', envelope));
});

it('invalidates project order only on the connected Hub feed with the current lease', async () => {
  const invalidate = vi.fn();
  h.call.mockImplementation(async (command: string) => command === 'runtime.request'
    ? { status: 200, body: { supported: true, hubId: 'hub', hosts: [] } } : true);
  const dispose = observeRemoteCatalog(scope, 'hub', invalidate);
  const envelope = { key: h.call.mock.calls[0]![1].key, expectedHost: scope };
  const tip = (properties = {}, expectedHost: RuntimeScope = scope) => emit('runtime.event', {
    ...envelope, expectedHost, data: JSON.stringify({ payload: { type: 'yuri:project-order-changed', properties } }),
  });
  try {
    tip();
    expect(invalidate).not.toHaveBeenCalled();
    emit('runtime.event', { ...envelope, type: 'reconnected' });
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalledTimes(1));
    tip({ hubId: 'another-hub' });
    tip({}, { ...scope, lease: 'old-lease' });
    expect(invalidate).toHaveBeenCalledTimes(1);
    tip({ occurredAt: 1 });
    tip({ hubId: 'hub', occurredAt: 2 });
    expect(invalidate).toHaveBeenCalledTimes(3);
    emit('runtime.disconnected', { ...envelope, reason: 'offline' });
    tip();
    expect(invalidate).toHaveBeenCalledTimes(4);
    emit('runtime.event', { ...envelope, type: 'reconnected' });
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalledTimes(5));
  } finally { dispose(); }
  tip();
  expect(invalidate).toHaveBeenCalledTimes(5);
  await vi.waitFor(() => expect(h.call).toHaveBeenLastCalledWith('runtime.stop', envelope));
});

it('retires old observers after a new authorization for the same instance', async () => {
  const connected = vi.fn(), disconnected = vi.fn(), received = vi.fn(), onHostStatus = vi.fn();
  h.call.mockImplementation(async (command: string) => command === 'runtime.request' ? { status: 200, body: {
    supported: true, hubId: 'hub', hosts: [{ id: 'host', instanceId: 'instance', scopeGeneration: 'scope-1', generation: 'wire-1' }],
  } } : true);
  const dispose = observeRemoteEvents(scope, target, { onEvent: received, onConnected: connected, onDisconnected: disconnected, onHostStatus });
  try {
    const envelope = { key: h.call.mock.calls[0]![1].key, expectedHost: scope };
    const tip = (type: string, properties: Record<string, unknown>) => emit('runtime.event', {
      ...envelope, data: JSON.stringify({ payload: { type, properties: { hubId: 'hub', hostId: 'host', ...properties } } }),
    });
    emit('runtime.event', { ...envelope, type: 'reconnected' });
    await vi.waitFor(() => expect(connected).toHaveBeenCalledOnce());
    tip('yuri:host-status', { host: { id: 'host', instanceId: 'instance', scopeGeneration: 'scope-1', generation: 'wire-2' } });
    tip('yuri:host-status', { host: { id: 'host', instanceId: 'instance', scopeGeneration: 'scope-1', generation: 'wire-1' } });
    tip('yuri:host-event', { generation: 'wire-1', payload: { type: 'message.updated' } });
    tip('yuri:host-event', { generation: 'wire-2', payload: { type: 'message.updated' } });
    tip('yuri:host-status', { host: { id: 'host', instanceId: 'instance', scopeGeneration: 'scope-2', generation: 'wire-3' } });
    tip('yuri:host-event', { generation: 'wire-3', payload: { type: 'message.updated' } });
    expect(received).toHaveBeenCalledExactlyOnceWith({ generation: 'wire-2', payload: { type: 'message.updated' } });
    expect(onHostStatus.mock.calls.map(([host]) => host.generation)).toEqual(['wire-1', 'wire-2', 'wire-3']);
    expect(disconnected).toHaveBeenCalledExactlyOnceWith('stale_host');
  } finally { dispose(); }
  await vi.waitFor(() => expect(h.call).toHaveBeenLastCalledWith('runtime.stop', { key: expect.any(String), expectedHost: scope }));
});

it('handles batched desktop runtime.events frames for both the catalog and event observers', async () => {
  const invalidate = vi.fn(), received = vi.fn(), connected = vi.fn();
  h.call.mockImplementation(async (command: string) => command === 'runtime.request' ? { status: 200, body: {
    supported: true, hubId: 'hub', hosts: [{ id: 'host', state: 'connected', instanceId: 'instance', scopeGeneration: 'scope-1', generation: 'wire-1' }],
  } } : true);
  const disposeCatalog = observeRemoteCatalog(scope, 'hub', invalidate);
  const disposeEvents = observeRemoteEvents(scope, target, { onEvent: received, onConnected: connected });
  const envelope = { key: h.call.mock.calls[0]![1].key, expectedHost: scope };
  const frame = (type: string, properties: Record<string, unknown>) => JSON.stringify({ payload: { type, properties: { hubId: 'hub', hostId: 'host', ...properties } } });
  try {
    emit('runtime.event', { ...envelope, type: 'reconnected' });
    await vi.waitFor(() => expect(connected).toHaveBeenCalledOnce());
    const before = invalidate.mock.calls.length;
    emit('runtime.events', { ...envelope, items: [
      frame('yuri:host-event', { generation: 'wire-1', payload: { type: 'session.created' } }),
      frame('yuri:host-event', { generation: 'wire-1', payload: { type: 'message.part.delta' } }),
      'not-json',
    ] });
    expect(received).toHaveBeenCalledTimes(2);
    expect(received.mock.calls[0]![0].payload.type).toBe('session.created');
    expect(invalidate.mock.calls.length).toBe(before + 1);
    emit('runtime.events', { ...envelope, expectedHost: { ...scope, lease: 'old' }, items: [frame('yuri:host-event', { generation: 'wire-1', payload: { type: 'session.created' } })] });
    expect(received).toHaveBeenCalledTimes(2);
  } finally {
    disposeCatalog(); disposeEvents();
  }
  await vi.waitFor(() => expect(h.call).toHaveBeenLastCalledWith('runtime.stop', envelope));
  expect(h.listeners.get('runtime.events')?.size ?? 0).toBe(0);
});
