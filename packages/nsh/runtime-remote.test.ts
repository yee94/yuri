import { beforeEach, expect, it, vi } from 'vitest';
import { bindRemoteRawRequest, bindRemoteRequest, observeRemoteEvents } from './runtime';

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
