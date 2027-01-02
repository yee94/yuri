import { expect, it, vi } from 'vitest';
import { createNativeHistoryCache, nativeHistoryCacheKey } from './history-cache';
import { messageFrom } from './model';
import { createAuthorizationCacheCleanup } from './authorization-cache-cleanup';
const message = (id: string, role = 'assistant', completed: number | undefined = 2) => messageFrom({ id, type: role, time: { created: 1, completed }, text: id })!;
const snapshot = (id: string) => ({ messages: [message(id)], cursor: 'opaque:older', complete: false, revert: null });
function storageFixture() {
  const values = new Map<string, string>();
  return { values, getItem: vi.fn(async (key: string) => values.get(key) ?? null), setItem: vi.fn(async (key: string, value: string) => { values.set(key, value); }), removeItem: vi.fn(async (key: string) => { values.delete(key); }) };
}
const authorizationKey = (connection = 'host', authorization = 'auth', id = 'session') => JSON.stringify([connection, authorization, 'session', '/repo', id]);
it('partitions a remote display seed by its Hub authorization and remote Host identity', () => {
  const connection = { id: 'fixture', label: 'Fixture', url: 'https://fixture.example', lastUsedAt: 0, authorizationID: 'fixture-authorization' };
  const target = { kind: 'session' as const, id: 'history-scope', title: 'History fixture', directory: '/fixture' };
  const remote = { hubId: 'hub', hostId: 'remote', instanceId: 'instance', scopeGeneration: 'first' };
  const local = nativeHistoryCacheKey(connection, target)!;
  const remoteKey = nativeHistoryCacheKey(connection, { ...target, remote })!;
  expect(remoteKey).not.toBe(local);
  // Exact retirement matches the first two entries, so a remote record stays inside its Hub authorization domain.
  expect(JSON.parse(remoteKey).slice(0, 2)).toEqual(['fixture', 'fixture-authorization']);
  expect(nativeHistoryCacheKey(connection, { ...target, remote: { ...remote, hostId: 'other' } })).not.toBe(remoteKey);
  expect(nativeHistoryCacheKey(connection, { ...target, remote: { ...remote, scopeGeneration: 'second' } })).not.toBe(remoteKey);
  expect(nativeHistoryCacheKey({ ...connection, authorizationID: undefined }, { ...target, remote })).toBeNull();
  expect(nativeHistoryCacheKey(null, target)).toBeNull();
});
it('publishes validation in memory only and does not revive it after an in-flight disk write', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage), key = authorizationKey();
  const validation = { generation: 2, at: 100 };
  const write = cache.write(key, snapshot('settled'), () => true, validation);
  expect(cache.validation(key)).toEqual(validation);
  cache.invalidateValidation(key);
  await write;
  expect(cache.validation(key)).toBeUndefined();
  const cold = createNativeHistoryCache(storage);
  expect((await cold.read(key))?.messages[0].id).toBe('settled');
  expect(cold.validation(key)).toBeUndefined();
  await cache.write(key, { ...snapshot('settled'), complete: true, messages: [{ ...message('live'), contextLive: true }] }, () => true, validation);
  expect(cache.peek(key)?.messages.map(row => [row.id, row.contextLive])).toEqual([['live', undefined]]);
  expect(cache.validation(key)).toBeUndefined();
});
it('rejects a completed disk seed at the final consumer when clear runs between Promise delivery callbacks', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage), key = authorizationKey();
  await cache.write(key, snapshot('old'), () => true); cache.clearMemory();
  const admitted = cache.captureRead(key), publish = vi.fn(), liveCurrent = () => true;
  const seedHistory = (value: ReturnType<typeof cache.peek>) => {
    if (!value || !liveCurrent()) return;
    // This is the synchronous consumer boundary immediately before its signal write.
    if (admitted()) publish(value.messages);
  };
  const read = cache.read(key);
  // read has already completed its final index write and returned the old snapshot.
  // Both callbacks receive that same snapshot; clear runs before the seed consumer.
  const clear = read.then(value => { expect(value?.messages[0].id).toBe('old'); return cache.clear(); });
  const consume = read.then(seedHistory);
  await clear; await consume;
  expect(liveCurrent()).toBe(true); expect(publish).not.toHaveBeenCalled(); expect(admitted()).toBe(false);
  await cache.write(key, snapshot('new-authority'), () => true);
  const nextAdmission = cache.captureRead(key), next = await cache.read(key);
  expect(nextAdmission()).toBe(true); expect(next?.messages[0].id).toBe('new-authority'); expect(admitted()).toBe(false);
});
it('rejects an already-peeked seed after even a failed clear and admits only newly captured authoritative seeds', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage), key = authorizationKey();
  await cache.write(key, snapshot('peeked-old'), () => true);
  const admitted = cache.captureRead(key), peeked = cache.peek(key), publish = vi.fn();
  expect(admitted()).toBe(true); expect(peeked?.messages[0].id).toBe('peeked-old');
  storage.setItem.mockRejectedValueOnce(Error('journal-full'));
  await expect(cache.clear()).rejects.toThrow('journal-full');
  if (admitted()) publish(peeked);
  expect(publish).not.toHaveBeenCalled();
  await cache.write(key, snapshot('fresh'), () => true);
  const freshAdmission = cache.captureRead(key);
  expect(freshAdmission()).toBe(true); expect(admitted()).toBe(false);
  expect(cache.peek(key)?.messages[0].id).toBe('fresh'); expect(cache.captureRead(null)()).toBe(false);
});
it('keeps seed admissions authorization-scoped while exact retirement is pending', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage);
  const a = authorizationKey('host', 'a'), b = authorizationKey('host', 'b');
  await cache.write(a, snapshot('a'), () => true); await cache.write(b, snapshot('b'), () => true);
  const old = cache.captureRead(a), fresh = cache.captureRead(b);
  const retiring = cache.retireAuthorization('host', 'a');
  expect(old()).toBe(false); expect(fresh()).toBe(true); await retiring;
  expect(cache.captureRead(a)()).toBe(false); expect(fresh()).toBe(true);
});
it('manually clears all history records and memory while preserving authorization tombstones and unrelated storage', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage), old = authorizationKey('host', 'old'), current = authorizationKey();
  await cache.write(old, snapshot('retired'), () => true); await cache.retireAuthorization('host', 'old');
  const live = snapshot('live'); await cache.write(current, live, () => true);
  for (const key of ['draft', 'pendingSend', 'queueEdit', 'receipt', 'attachments', 'settings', 'credentials']) storage.values.set(key, key);
  await cache.clear();
  expect(cache.peek(current)).toBeUndefined(); expect(live.messages[0].id).toBe('live');
  expect([...storage.values.keys()].filter(key => key.includes(':record:'))).toEqual([]);
  const cold = createNativeHistoryCache(storage);
  expect(await cold.read(current)).toBeUndefined(); await cold.write(old, snapshot('forbidden'), () => true);
  expect(await cold.read(old)).toBeUndefined();
  for (const key of ['draft', 'pendingSend', 'queueEdit', 'receipt', 'attachments', 'settings', 'credentials']) expect(storage.values.get(key)).toBe(key);
  await cache.write(current, snapshot('new-authority'), () => true);
  expect((await createNativeHistoryCache(storage).read(current))?.messages[0].id).toBe('new-authority');
});
it('fences a pre-clear in-flight read and queued write while allowing writes admitted after the clear boundary', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage);
  await cache.write('read', snapshot('old-read'), () => true);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  const get = storage.getItem.getMockImplementation()!;
  storage.getItem.mockImplementation(async key => { if (key.includes(':record:')) { entered(); await gate; } return get(key); });
  const read = cache.read('read'); await started;
  const queuedRead = cache.read('read');
  const queued = cache.write('queued', snapshot('old-queued'), () => true);
  const clear = cache.clear(), newWrite = cache.write('new', snapshot('new-authority'), () => true);
  expect(cache.peek('read')).toBeUndefined(); release();
  expect(await read).toBeUndefined(); expect(await queuedRead).toBeUndefined(); await queued; await clear; await newWrite;
  expect(cache.peek('read')).toBeUndefined(); expect(cache.peek('queued')).toBeUndefined();
  expect((await createNativeHistoryCache(storage).read('new'))?.messages[0].id).toBe('new-authority');
  expect([...storage.values.values()].some(raw => raw.includes('old-queued'))).toBe(false);
});
it('fences an in-flight write before it can publish a memory seed after clear', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  const get = storage.getItem.getMockImplementation()!; let held = false;
  storage.getItem.mockImplementation(async key => { if (!held) { held = true; entered(); await gate; } return get(key); });
  const old = cache.write('old', snapshot('old-authority'), () => true); await started;
  const clear = cache.clear(); release(); await old; await clear;
  expect(cache.peek('old')).toBeUndefined(); expect(await createNativeHistoryCache(storage).read('old')).toBeUndefined();
});
it('journals indexed, pending and garbage records, continues after a failed slot, and retries explicitly after restart', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage), a = authorizationKey('host', 'a'), b = authorizationKey('host', 'b');
  await cache.write(a, snapshot('a'), () => true); await cache.write(b, snapshot('b'), () => true);
  const indexKey = 'nsh:history-cache:v1:index';
  const first = JSON.parse(storage.values.get(indexKey)!);
  const aSlot = first.entries.find((entry: { key: string }) => entry.key === a).slot;
  const remove = storage.removeItem.getMockImplementation()!;
  storage.removeItem.mockImplementation(async slot => { if (slot === aSlot) throw Error('locked'); await remove(slot); });
  await expect(cache.retireAuthorization('host', 'a')).rejects.toThrow('locked');
  const set = storage.setItem.getMockImplementation()!; let writes = 0;
  // The first write persists cleanup of A's retained garbage, then candidate/content/commit.
  storage.setItem.mockImplementation(async (slot, raw) => { if (++writes === 4) throw Error('interrupted-commit'); await set(slot, raw); });
  await expect(cache.write(b, snapshot('pending-b'), () => true)).rejects.toThrow('interrupted-commit');
  storage.setItem.mockImplementation(set);
  expect(JSON.parse(storage.values.get(indexKey)!).pending).toBeDefined();
  await expect(cache.clear()).rejects.toThrow('locked');
  expect([...storage.values.keys()].filter(slot => slot.includes(':record:'))).toEqual([aSlot]);
  const journal = JSON.parse(storage.values.get(indexKey)!);
  expect(journal.entries).toEqual([]); expect(journal.garbage).toEqual([aSlot]); expect(journal.pending).toBeUndefined();
  const cold = createNativeHistoryCache(storage);
  expect(await cold.read(b)).toBeUndefined();
  await expect(cold.clear()).rejects.toThrow('locked');
  storage.removeItem.mockImplementation(remove); await cold.clear();
  expect([...storage.values.keys()].filter(slot => slot.includes(':record:'))).toEqual([]);
  await cold.write(a, snapshot('retired-revival'), () => true); expect(await cold.read(a)).toBeUndefined();
});
it.each([1, 2])('rejects clear journal write failure %i and supports idempotent explicit retry', async failAt => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage);
  await cache.write('scope', snapshot('old'), () => true);
  const set = storage.setItem.getMockImplementation()!; let writes = 0;
  storage.setItem.mockImplementation(async (slot, raw) => { if (++writes === failAt) throw Error('journal-full'); await set(slot, raw); });
  await expect(cache.clear()).rejects.toThrow('journal-full'); expect(cache.peek('scope')).toBeUndefined();
  if (failAt === 1) expect(storage.removeItem).not.toHaveBeenCalled();
  storage.setItem.mockImplementation(set); const cold = createNativeHistoryCache(storage); await cold.clear();
  expect(await cold.read('scope')).toBeUndefined(); expect(storage.values.size).toBe(1);
});
it('coalesces concurrent clears and preserves authoritative writes queued after their shared boundary', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage);
  await cache.write('old', snapshot('old'), () => true);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  const remove = storage.removeItem.getMockImplementation()!;
  storage.removeItem.mockImplementation(async slot => { entered(); await gate; await remove(slot); });
  const first = cache.clear(); await started;
  const newWrite = cache.write('new', snapshot('new'), () => true), second = cache.clear();
  expect(first).toBe(second); release(); await first; await newWrite;
  expect((await cache.read('new'))?.messages[0].id).toBe('new');
});
it('never reuses an old failed-clear slot for a new write after restart, even when clock and entropy repeat', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000), entropy = vi.spyOn(Math, 'random').mockReturnValue(0.5);
  try {
    const storage = storageFixture(), cache = createNativeHistoryCache(storage), old = authorizationKey('host', 'old'), fresh = authorizationKey('host', 'new');
    await cache.write(old, snapshot('old'), () => true);
    const oldSlot = [...storage.values.keys()].find(slot => slot.includes(':record:'))!;
    const remove = storage.removeItem.getMockImplementation()!;
    storage.removeItem.mockImplementation(async slot => { if (slot === oldSlot) throw Error('locked'); await remove(slot); });
    await expect(cache.clear()).rejects.toThrow('locked');
    const cold = createNativeHistoryCache(storage); await cold.write(fresh, snapshot('fresh'), () => true);
    const index = JSON.parse(storage.values.get('nsh:history-cache:v1:index')!);
    expect(index.entries[0].slot).not.toBe(oldSlot); expect(index.garbage).toContain(oldSlot);
    const reference = cold.peek(fresh);
    storage.removeItem.mockImplementation(remove); await cold.retireAuthorization('host', 'old');
    expect(cold.peek(fresh)).toBe(reference); expect((await createNativeHistoryCache(storage).read(fresh))?.messages[0].id).toBe('fresh');
  } finally { clock.mockRestore(); entropy.mockRestore(); }
});
it('isolates a permanently undeletable authorization through the real cleanup runner and across restart', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage);
  const a = authorizationKey('host', 'a'), b = authorizationKey('host', 'b'), fresh = authorizationKey('host', 'new');
  await cache.write(a, snapshot('a'), () => true); await cache.write(b, snapshot('b'), () => true);
  await cache.write(fresh, snapshot('fresh'), () => true); const reference = cache.peek(fresh);
  const indexKey = 'nsh:history-cache:v1:index';
  const entries = JSON.parse(storage.values.get(indexKey)!).entries as { key: string; slot: string }[];
  const aSlot = entries.find(entry => entry.key === a)!.slot, bSlot = entries.find(entry => entry.key === b)!.slot;
  const remove = storage.removeItem.getMockImplementation()!;
  storage.removeItem.mockImplementation(async slot => { if (slot === aSlot) throw Error('a-locked'); await remove(slot); });
  const acked: string[] = [];
  const runner = (current: ReturnType<typeof createNativeHistoryCache>) => createAuthorizationCacheCleanup({
    ready: async () => ({ owner: 'root', tickets: ['a', 'b'] }), list: async () => ['a', 'b'],
    claim: async (_, ticket) => ({ connectionID: 'host', authorizationID: ticket }), ack: async (_, ticket) => { acked.push(ticket); },
  }, (connection, authorization) => current.retireAuthorization(connection, authorization));
  expect(await runner(cache).run()).toEqual({ completed: ['b'], failed: ['a'] });
  expect(acked).toEqual(['b']); expect(storage.values.has(bSlot)).toBe(false); expect(storage.values.has(aSlot)).toBe(true);
  expect(cache.peek(fresh)).toBe(reference);
  await cache.write(authorizationKey('other', 'auth'), snapshot('other'), () => true);
  expect((await cache.read(fresh))?.messages[0].id).toBe('fresh');
  const cold = createNativeHistoryCache(storage);
  expect(await runner(cold).run()).toEqual({ completed: ['b'], failed: ['a'] });
  const index = JSON.parse(storage.values.get(indexKey)!);
  expect(index.garbage).toContain(aSlot); expect(index.owners[aSlot]).toBe(JSON.stringify(['host', 'a']));
  expect(await cold.read(a)).toBeUndefined(); expect((await cold.read(fresh))?.messages[0].id).toBe('fresh');
});
it.each(['garbage', 'pending'] as const)('recovers the owner of legacy v1 %s without allowing unknown ownership to count as completion', async journal => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage), a = authorizationKey('host', 'a'), b = authorizationKey('host', 'b');
  await cache.write(a, snapshot('a'), () => true); await cache.write(b, snapshot('b'), () => true);
  const indexKey = 'nsh:history-cache:v1:index', index = JSON.parse(storage.values.get(indexKey)!);
  const aEntry = index.entries.find((entry: { key: string }) => entry.key === a);
  index.entries = index.entries.filter((entry: { key: string }) => entry.key !== a);
  index.garbage = journal === 'garbage' ? [aEntry.slot] : [];
  if (journal === 'pending') index.pending = aEntry.slot;
  delete index.owners; storage.values.set(indexKey, JSON.stringify(index));
  const originalRecord = storage.values.get(aEntry.slot)!; storage.values.set(aEntry.slot, '{unknown');
  const remove = storage.removeItem.getMockImplementation()!;
  storage.removeItem.mockImplementation(async slot => { if (slot === aEntry.slot) throw Error('unknown-owner'); await remove(slot); });
  const cold = createNativeHistoryCache(storage);
  await expect(cold.retireAuthorization('host', 'b')).rejects.toThrow('unknown-owner');
  expect(JSON.parse(storage.values.get(indexKey)!).garbage).toContain(aEntry.slot);
  storage.values.set(aEntry.slot, originalRecord);
  await cold.retireAuthorization('host', 'b');
  const recovered = JSON.parse(storage.values.get(indexKey)!);
  expect(recovered.owners[aEntry.slot]).toBe(JSON.stringify(['host', 'a']));
  await expect(createNativeHistoryCache(storage).retireAuthorization('host', 'a')).rejects.toThrow('unknown-owner');
});
it('does not ACK physical deletion until the remaining garbage journal write commits', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage), key = authorizationKey();
  await cache.write(key, snapshot('old'), () => true);
  const set = storage.setItem.getMockImplementation()!; let writes = 0;
  storage.setItem.mockImplementation(async (slot, raw) => { if (++writes === 2) throw Error('journal-full'); await set(slot, raw); });
  await expect(cache.retireAuthorization('host', 'auth')).rejects.toThrow('journal-full');
  expect([...storage.values.keys()].filter(slot => slot.includes(':record:'))).toHaveLength(0);
  storage.setItem.mockImplementation(set);
  await createNativeHistoryCache(storage).retireAuthorization('host', 'auth');
  expect(JSON.parse(storage.values.get('nsh:history-cache:v1:index')!).garbage).toEqual([]);
});
it('persists the retirement journal before deletion and retries physical failures after restart', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage), key = authorizationKey();
  await cache.write(key, snapshot('secret-history'), () => true);
  storage.removeItem.mockRejectedValueOnce(Error('locked'));
  await expect(cache.retireAuthorization('host', 'auth')).rejects.toThrow('locked');
  expect(cache.peek(key)).toBeUndefined();
  expect([...storage.values.values()].some(value => value.includes('secret-history'))).toBe(true);
  const cold = createNativeHistoryCache(storage);
  await cold.retireAuthorization('host', 'auth');
  expect(await cold.read(key)).toBeUndefined();
  expect([...storage.values.values()].some(value => value.includes('secret-history'))).toBe(false);
  await cold.retireAuthorization('host', 'auth');
});
it('keeps a partial multi-session deletion retryable without deleting other authorization records', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage);
  for (const id of ['one', 'two']) await cache.write(authorizationKey('host', 'auth', id), snapshot(id), () => true);
  const fresh = authorizationKey('host', 'fresh'); await cache.write(fresh, snapshot('fresh'), () => true);
  const remove = storage.removeItem.getMockImplementation()!; let removed = 0;
  storage.removeItem.mockImplementation(async key => { if (++removed === 2) throw Error('partial'); await remove(key); });
  await expect(cache.retireAuthorization('host', 'auth')).rejects.toThrow('partial');
  const cold = createNativeHistoryCache(storage); await cold.retireAuthorization('host', 'auth');
  expect((await cold.read(fresh))?.messages[0].id).toBe('fresh');
  expect([...storage.values.keys()].filter(key => key.includes(':record:'))).toHaveLength(1);
});
it('retires both committed records and an interrupted candidate journal before ACK', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage), key = authorizationKey();
  await cache.write(key, snapshot('old'), () => true);
  const set = storage.setItem.getMockImplementation()!; let writes = 0;
  storage.setItem.mockImplementation(async (slot, raw) => { if (++writes === 3) throw Error('commit'); await set(slot, raw); });
  await expect(cache.write(key, snapshot('candidate'), () => true)).rejects.toThrow('commit');
  storage.setItem.mockImplementation(set);
  await cache.retireAuthorization('host', 'auth');
  expect([...storage.values.keys()].filter(slot => slot.includes(':record:'))).toHaveLength(0);
  expect(await createNativeHistoryCache(storage).read(key)).toBeUndefined();
});
it('does not delete when the tombstone write fails and allows exact receipt retry', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage), key = authorizationKey();
  await cache.write(key, snapshot('old'), () => true);
  storage.setItem.mockRejectedValueOnce(Error('full'));
  await expect(cache.retireAuthorization('host', 'auth')).rejects.toThrow('full');
  expect(storage.removeItem).not.toHaveBeenCalled();
  expect(cache.peek(key)).toBeUndefined();
  await cache.write(key, snapshot('blocked'), () => true);
  await cache.retireAuthorization('host', 'auth');
  expect(await createNativeHistoryCache(storage).read(key)).toBeUndefined();
});
it('fences an in-flight read, queued writes and a same-authorization invalidation without touching new auth refs', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage), key = authorizationKey(), fresh = authorizationKey('host', 'new');
  await cache.write(key, snapshot('old'), () => true);
  const next = snapshot('fresh'); await cache.write(fresh, next, () => true); const retained = cache.peek(fresh);
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }), blocked = new Promise<void>(resolve => { release = resolve; });
  const get = storage.getItem.getMockImplementation()!;
  storage.getItem.mockImplementation(async slot => { if (slot.includes(':record:')) { entered(); await blocked; } return get(slot); });
  const read = cache.read(key); await started;
  const write = cache.write(key, snapshot('queued'), () => true);
  const retire = cache.retireAuthorization('host', 'auth');
  expect(cache.peek(key)).toBeUndefined(); release();
  expect(await read).toBeUndefined(); await write; await retire;
  await cache.invalidate(key);
  expect(cache.peek(fresh)).toBe(retained);
  await createNativeHistoryCache(storage).write(key, snapshot('revival'), () => true);
  expect(await createNativeHistoryCache(storage).read(key)).toBeUndefined();
});
it('physically retires only the exact authorization and permanently rejects its old keys', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage);
  const retired = authorizationKey(), other = [authorizationKey('host-extra'), authorizationKey('host', 'auth-new')];
  await cache.write(retired, snapshot('retired'), () => true);
  for (const key of other) await cache.write(key, snapshot(key), () => true);
  storage.values.set('draft:host', 'untouched');
  await cache.retireAuthorization('host', 'auth');
  expect(cache.peek(retired)).toBeUndefined();
  await cache.write(retired, snapshot('revived'), () => true);
  const cold = createNativeHistoryCache(storage);
  await cold.write(retired, snapshot('cold-revival'), () => true);
  expect(await cold.read(retired)).toBeUndefined();
  for (const key of other) expect((await cold.read(key))?.messages[0].id).toBe(key);
  expect(storage.values.get('draft:host')).toBe('untouched');
  expect([...storage.values.values()].some(value => value.includes('"id":"retired"'))).toBe(false);
});
it('partitions by authorization and target, not endpoint/lease; legacy unknown authorization opts out', () => {
  const connection = { id: 'host', authorizationID: 'auth', url: 'https://host.example', label: '', lastUsedAt: 0 }, target = { kind: 'session' as const, directory: '/repo', id: 'session', title: '' };
  const key = nativeHistoryCacheKey(connection, target);
  expect(nativeHistoryCacheKey({ ...connection, url: 'https://relay.example' }, target)).toBe(key);
  for (const changed of [{ ...connection, id: 'other' }, { ...connection, authorizationID: 'new' }]) expect(nativeHistoryCacheKey(changed, target)).not.toBe(key);
  expect(nativeHistoryCacheKey({ ...connection, authorizationID: undefined }, target)).toBeNull();
  expect(nativeHistoryCacheKey(connection, { ...target, directory: '/other' })).not.toBe(key);
});
it('restores a settled contiguous snapshot across cache instances, including opaque cursor and exact body', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage), value = snapshot('full');
  value.messages[0].content = [{ id: 'tool', type: 'tool', state: { status: 'completed', output: 'full output' } }];
  value.messages[0].contextContent = value.messages[0].content;
  await cache.write('scope', value, () => true);
  expect(cache.peek('scope')?.messages[0]).toBe(value.messages[0]);
  const cold = createNativeHistoryCache(storage), restored = await cold.read('scope');
  expect(restored).toEqual(value); expect(cold.peek('scope')).toBe(restored);
  expect(restored?.messages[0].contextContent).toBe(restored?.messages[0].content);
  expect(await cold.read('other')).toBeUndefined();
});
it('keeps a running tail and its provisional rows for display, but never validates that window', async () => {
  const compaction = messageFrom({ id: 'compaction', type: 'compaction' })!, done = message('done'), live = { ...message('live'), contextLive: true }; live.time = { created: 2 };
  const sent = message('sent', 'user'), validation = { generation: 1, at: 100 };
  const storage = storageFixture(), cache = createNativeHistoryCache(storage);
  await cache.write('scope', { ...snapshot('unused'), messages: [compaction, done, live, sent], provisional: ['live', 'sent', 'gone'] }, () => true, validation);
  expect(cache.validation('scope')).toBeUndefined();
  const restored = await createNativeHistoryCache(storage).read('scope');
  expect(restored?.messages.map(row => row.id)).toEqual(['compaction', 'done', 'live', 'sent']);
  expect(restored?.messages[2].contextLive).toBeUndefined();
  expect(restored?.provisional).toEqual(['live', 'sent']);
  await cache.write('scope', { ...snapshot('unused'), messages: [compaction, done] }, () => true, validation);
  expect(cache.validation('scope')).toEqual(validation);
});
it('keeps the old durable snapshot after failed slot/index commit and recovers the journal on next read', async () => {
  for (const failAt of [2, 3]) {
    const storage = storageFixture(), cache = createNativeHistoryCache(storage);
    await cache.write('scope', snapshot('old'), () => true);
    let calls = 0; const original = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation(async (key, value) => { if (++calls === failAt) throw Error('disk-full'); await original(key, value); });
    await expect(cache.write('scope', snapshot('new'), () => true)).rejects.toThrow('disk-full');
    storage.setItem.mockImplementation(original);
    const restored = await createNativeHistoryCache(storage).read('scope');
    expect(restored?.messages[0].id).toBe('old');
    expect(storage.values.size).toBe(2);
  }
});
it('fences late writes/invalidation and keeps unrelated sessions intact', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage); let current = true;
  const work = cache.write('scope', snapshot('stale'), () => current); current = false; await work;
  expect(await createNativeHistoryCache(storage).read('scope')).toBeUndefined();
  await cache.write('other', snapshot('other'), () => true);
  const write = cache.write('scope', snapshot('removed'), () => true), clear = cache.invalidate('scope'); await Promise.all([write, clear]);
  expect(cache.peek('scope')).toBeUndefined(); expect(await createNativeHistoryCache(storage).read('scope')).toBeUndefined();
  expect((await cache.read('other'))?.messages[0].id).toBe('other');
});
it('bounds memory LRU separately from durable byte/session retention and evicts in one transaction', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage, { sessions: 2, bytes: 4000, durableSessions: 3 });
  await cache.write('a', snapshot('a'), () => true); await cache.write('b', snapshot('b'), () => true); cache.peek('a');
  await cache.write('c', snapshot('c'), () => true); expect(cache.peek('b')).toBeUndefined();
  await cache.write('d', snapshot('d'), () => true);
  const cold = createNativeHistoryCache(storage, { sessions: 2, bytes: 4000, durableSessions: 3 });
  expect(await cold.read('a')).toBeUndefined(); expect((await cold.read('d'))?.messages[0].id).toBe('d');
  expect(storage.values.size).toBe(4);
  const giant = snapshot('huge'); giant.messages[0].text = 'x'.repeat(5000); await cache.write('giant', giant, () => true);
  expect(cache.peek('giant')).toBeUndefined(); expect(await cold.read('giant')).toBeUndefined();
});
it('keeps settled turn changes beside the snapshot so a cold seed presents them together', async () => {
  vi.useFakeTimers();
  try {
    const storage = storageFixture(), cache = createNativeHistoryCache(storage), key = authorizationKey();
    await cache.write(key, snapshot('settled'), () => true);
    const files = [{ path: 'src/a.ts', additions: 3, deletions: 1, status: 'modified' as const, patch: '@@ -1 +1 @@\n-a\n+b' }];
    cache.rememberTurnChanges(key, 'turn-a', files);
    expect(cache.peekTurnChanges(key, 'turn-a')).toBe(files);
    await vi.advanceTimersByTimeAsync(300);
    const cold = createNativeHistoryCache(storage);
    expect(cold.peekTurnChanges(key, 'turn-a')).toBeUndefined();
    expect((await cold.read(key))?.messages[0].id).toBe('settled');
    // Disk keeps the card summary; the sheet reads file bodies lazily.
    expect(cold.peekTurnChanges(key, 'turn-a')).toEqual([{ path: 'src/a.ts', additions: 3, deletions: 1, status: 'modified' }]);
    // A later history write carries the remembered entries instead of dropping them.
    await cold.write(key, snapshot('newer'), () => true);
    const again = createNativeHistoryCache(storage);
    await again.read(key);
    expect(again.peekTurnChanges(key, 'turn-a')?.[0].path).toBe('src/a.ts');
  } finally { vi.useRealTimers(); }
});
it('drops turn changes with clear, host memory reset and authorization retirement', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage), key = authorizationKey(), other = authorizationKey('host', 'other');
  const files = [{ path: 'a.ts', additions: 1, deletions: 0 }];
  cache.rememberTurnChanges(key, 'turn', files); cache.rememberTurnChanges(other, 'turn', files);
  await cache.retireAuthorization('host', 'auth');
  expect(cache.peekTurnChanges(key, 'turn')).toBeUndefined();
  expect(cache.peekTurnChanges(other, 'turn')).toBe(files);
  cache.clearMemory();
  expect(cache.peekTurnChanges(other, 'turn')).toBeUndefined();
  cache.rememberTurnChanges(other, 'turn', files);
  await cache.clear();
  expect(cache.peekTurnChanges(other, 'turn')).toBeUndefined();
});
it('ignores malformed persisted turn changes without rejecting the snapshot', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage); await cache.write('scope', snapshot('row'), () => true);
  const slot = [...storage.values.keys()].find(key => key.includes(':record:'))!;
  const raw = JSON.parse(storage.values.get(slot)!);
  storage.values.set(slot, JSON.stringify({ ...raw, turnChanges: { bad: [{ path: 'a.ts', additions: 'x', deletions: 0 }], good: [{ path: 'b.ts', additions: 2, deletions: 0 }] } }));
  const cold = createNativeHistoryCache(storage);
  expect((await cold.read('scope'))?.messages[0].id).toBe('row');
  expect(cold.peekTurnChanges('scope', 'bad')).toBeUndefined();
  expect(cold.peekTurnChanges('scope', 'good')).toEqual([{ path: 'b.ts', additions: 2, deletions: 0 }]);
});
it('rejects malformed or cross-scope records without fabricating authoritative empty data', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage); await cache.write('scope', snapshot('row'), () => true);
  const slot = [...storage.values.keys()].find(key => key.includes(':record:'))!;
  storage.values.set(slot, JSON.stringify({ version: 1, key: 'other', snapshot: snapshot('row') }));
  expect(await createNativeHistoryCache(storage).read('scope')).toBeUndefined();
  storage.values.set(slot, '{'); await expect(createNativeHistoryCache(storage).read('scope')).rejects.toThrow();
});
it('makes room inside the shared Storage quota before writing, instead of failing after the fact', async () => {
  const quota = 6000, storage = storageFixture(), original = storage.setItem.getMockImplementation()!;
  const used = (values: Map<string, string>) => [...values].reduce((sum, [key, value]) => sum + Buffer.byteLength(key) + Buffer.byteLength(value), 0);
  storage.setItem.mockImplementation(async (key: string, value: string) => {
    const next = new Map(storage.values); next.set(key, value);
    if (used(next) > quota) throw Object.assign(Error('storage is full'), { code: 'ERR_NSH_QUOTA_EXCEEDED' });
    return original(key, value);
  });
  const limits = { sessions: 12, bytes: 1_000_000, durableSessions: 150, durableBytes: 3600 };
  const cache = createNativeHistoryCache(storage, limits);
  const sized = (id: string) => { const value = snapshot(id); value.messages[0].text = '界'.repeat(300); return value; };
  for (const id of ['a', 'b', 'c', 'd', 'e']) await cache.write(id, sized(id), () => true);
  expect(used(storage.values)).toBeLessThanOrEqual(quota);
  const cold = createNativeHistoryCache(storage, limits);
  expect((await cold.read('e'))?.messages[0].id).toBe('e');
  expect(await cold.read('a')).toBeUndefined();
});
it('persists the newest part of an oversized window with an unknown cursor while memory keeps all of it', async () => {
  const storage = storageFixture(), limits = { sessions: 12, bytes: 1_000_000, durableSessions: 150, durableBytes: 4000 };
  const cache = createNativeHistoryCache(storage, limits);
  const messages = Array.from({ length: 12 }, (_, index) => { const row = message(`m-${index}`); row.text = 'x'.repeat(300); return row; });
  await cache.write('scope', { messages, cursor: 'opaque:older', complete: false, revert: null, provisional: ['m-0', 'm-11'] }, () => true);
  expect(cache.peek('scope')?.messages).toHaveLength(12);
  const restored = await createNativeHistoryCache(storage, limits).read('scope');
  expect(restored?.partial).toBe(true); expect(restored?.cursor).toBeNull(); expect(restored?.complete).toBe(false);
  expect(restored?.messages.at(-1)?.id).toBe('m-11');
  expect(restored!.messages.length).toBeLessThan(12);
  expect(restored?.provisional).toEqual(['m-11']);
});
it('does not serialize tool payloads older than the durable suffix', async () => {
  const storage = storageFixture(), limits = { sessions: 12, bytes: 1_000_000, durableSessions: 150, durableBytes: 4000 };
  const cache = createNativeHistoryCache(storage, limits);
  const toJSON = vi.fn(() => 'x'.repeat(50_000));
  const old = messageFrom({ id: 'old', type: 'assistant', time: { created: 1, completed: 2 }, parts: [
    { type: 'tool', tool: 'read', state: { status: 'completed', output: { toJSON } } },
  ] })!;
  const messages = [old, { ...message('large'), text: 'y'.repeat(4000) }, message('latest')];
  await cache.write('scope', { ...snapshot('latest'), messages }, () => true);
  expect(toJSON).not.toHaveBeenCalled();
  expect(cache.peek('scope')?.messages).toHaveLength(3);
  expect((await createNativeHistoryCache(storage, limits).read('scope'))?.messages.map(m => m.id)).toEqual(['latest']);
});
it('stores settled bulky tool output as the Host slim part on disk only, and writes shared contextContent once', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage);
  const image = { type: 'image', data: 'A'.repeat(40_000) };
  const raw = { id: 'tooling', type: 'assistant', time: { created: 1, completed: 2 }, parts: [
    { id: 'big', type: 'tool', tool: 'read', state: { status: 'completed', title: 'shot.png', input: { filePath: 'shot.png' }, content: [image] } },
    { id: 'small', type: 'tool', tool: 'read', state: { status: 'completed', title: 'a.ts', input: { filePath: 'a.ts' }, output: 'short' } },
    { id: 'edit', type: 'tool', tool: 'edit', state: { status: 'completed', title: 'b.ts', output: 'x'.repeat(40_000) } },
  ] };
  const tooling = messageFrom(raw)!, running = messageFrom({ ...raw, id: 'running', time: { created: 3 } })!;
  await cache.write('scope', { messages: [message('user', 'user'), tooling, running], cursor: null, complete: true, revert: null }, () => true);
  expect(cache.peek('scope')?.messages[1]).toBe(tooling);
  const slot = [...storage.values.keys()].find(name => name.includes(':record:'))!;
  // Only the running message keeps the image, deduplicated once on disk instead of 3x across content/tools/contextRaw.
  expect(storage.values.get(slot)!.split(image.data).length - 1).toBe(1);
  const restored = (await createNativeHistoryCache(storage).read('scope'))!;
  const [, cold, live] = restored.messages;
  const big = cold.content!.find(part => part.id === 'big')!;
  expect(big.slim).toBe(true); expect(big.state).toEqual({ status: 'completed', title: 'shot.png', input: { filePath: 'shot.png' } });
  expect(cold.tools.find(part => part.id === 'big')?.slim).toBe(true);
  expect(cold.tools.find(part => part.id === 'big')).toBe(big);
  expect((cold.contextRaw!.parts as Array<Record<string, unknown>>).find(part => part.id === 'big')).toBe(big);
  expect(cold.content!.find(part => part.id === 'small')?.slim).toBeUndefined();
  expect(cold.content!.find(part => part.id === 'edit')?.slim).toBeUndefined();
  expect(cold.contextContent).toBe(cold.content);
  // A message still running keeps its whole output across content, tools, and contextRaw with shared references.
  const liveBig = live.content!.find(part => part.id === 'big')!;
  expect(liveBig.slim).toBeUndefined();
  expect(live.tools.find(part => part.id === 'big')).toBe(liveBig);
  expect((live.contextRaw!.parts as Array<Record<string, unknown>>).find(part => part.id === 'big')).toBe(liveBig);
});
it('keeps the latest loaded window whole in memory and evicts older sessions first', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage, { sessions: 4, bytes: 60_000, durableSessions: 4 });
  const rows = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => { const row = message(`${prefix}${index}`); row.text = 'x'.repeat(1000); return row; });
  // Each window fits the budget alone; together they do not.
  await cache.write('a', { messages: rows('a', 12), cursor: 'opaque:a', complete: false, revert: null }, () => true);
  await cache.write('b', { messages: rows('b', 16), cursor: 'opaque:b', complete: false, revert: null }, () => true);
  expect(cache.peek('a')).toBeUndefined();
  const kept = cache.peek('b');
  expect(kept?.messages).toHaveLength(16); expect(kept?.cursor).toBe('opaque:b'); expect(kept?.partial).toBeUndefined();
});
it('keeps only the newest rows of a window beyond the whole memory budget, as a partial seed', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage, { sessions: 4, bytes: 8000, durableSessions: 4 });
  const rows = Array.from({ length: 10 }, (_, index) => { const row = message(`w${index}`); row.text = 'x'.repeat(1000); return row; });
  await cache.write('b', { messages: rows, cursor: 'opaque:older', complete: false, revert: null }, () => true, { generation: 1, at: 1 });
  const kept = cache.peek('b')!;
  expect(kept.messages.length).toBeGreaterThan(0); expect(kept.messages.length).toBeLessThan(10);
  expect(kept.messages).toEqual(rows.slice(-kept.messages.length));
  expect(kept).toMatchObject({ cursor: null, complete: false, partial: true });
  expect(cache.validation('b')).toBeUndefined();
});

it('coalesces a burst of page writes into one delayed disk record, and a flush commits at once across suspension', async () => {
  vi.useFakeTimers();
  try {
    const storage = storageFixture(), cache = createNativeHistoryCache(storage, undefined, { durableDelay: 1000 }), key = authorizationKey();
    const records = () => [...storage.values.keys()].filter(name => name.startsWith('nsh:history-cache:v1:record:'));
    const stored = async () => (await createNativeHistoryCache(storage).read(key))?.messages.map(row => row.id);
    const writes = ['p1', 'p2', 'p3'].map(id => cache.write(key, snapshot(id), () => true));
    expect(cache.peek(key)?.messages[0].id).toBe('p3');
    await vi.advanceTimersByTimeAsync(999);
    expect(records()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1); await Promise.all(writes);
    expect(records()).toHaveLength(1);
    expect(storage.setItem.mock.calls.filter(([name]) => name.startsWith('nsh:history-cache:v1:record:'))).toHaveLength(1);
    expect(await stored()).toEqual(['p3']);

    // Suspension retires runtime currency right after the flush; the flushed record still commits.
    let current = true;
    const pending = cache.write(key, snapshot('left'), () => current);
    cache.flushDurable(); current = false;
    await pending;
    expect(await stored()).toEqual(['left']);

    // Without a flush, a write that lost its currency during the quiet period is dropped as before.
    const stale = cache.write(key, snapshot('stale'), () => current);
    await vi.advanceTimersByTimeAsync(1000); await stale;
    expect(await stored()).toEqual(['left']);
  } finally { vi.useRealTimers(); }
});

it('retainMemory populates memory only without disk writes, never overwrites existing entries, and respects retirement and settlement fences', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage), key = authorizationKey(), retiredKey = authorizationKey('host', 'retired');
  const validation = { generation: 2, at: 1234 };
  expect(cache.retainMemory(key, snapshot('prefetched'), () => false, validation)).toBe(false);
  expect(cache.peek(key)).toBeUndefined();
  expect(cache.retainMemory(key, snapshot('prefetched'), () => true, validation)).toBe(true);
  expect(cache.peek(key)?.messages[0].id).toBe('prefetched');
  expect(cache.validation(key)).toEqual(validation);
  expect(storage.setItem).not.toHaveBeenCalled();

  // Never overwrites an existing memory entry.
  expect(cache.retainMemory(key, snapshot('overwrite'), () => true, { generation: 3, at: 5678 })).toBe(false);
  expect(cache.peek(key)?.messages[0].id).toBe('prefetched');
  expect(cache.validation(key)).toEqual(validation);

  // Unsettled snapshot drops validation while still seeding memory.
  const runningKey = authorizationKey('host', 'running');
  const live = { ...message('live'), time: { created: 1 } };
  expect(cache.retainMemory(runningKey, { ...snapshot('unused'), messages: [live] }, () => true, validation)).toBe(true);
  expect(cache.peek(runningKey)?.messages[0].id).toBe('live');
  expect(cache.validation(runningKey)).toBeUndefined();

  // Retired authorization is rejected.
  await cache.retireAuthorization('host', 'retired');
  expect(cache.retainMemory(retiredKey, snapshot('blocked'), () => true, validation)).toBe(false);
  expect(cache.peek(retiredKey)).toBeUndefined();
});

it('slims oversized snapshot.files on disk while preserving authoritative fileCount and truncated flag', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage);
  const hugeFiles = Array.from({ length: 5000 }, (_, i) => `dir/sub/file_${String(i).padStart(5, '0')}.ts`);
  const msg = messageFrom({
    id: 'huge-snap',
    type: 'assistant',
    finish: 'stop',
    time: { created: 1, completed: 2 },
    snapshot: { start: 'sha1', end: 'sha2', files: hugeFiles },
    content: [{ type: 'text', text: 'Synced.' }],
  })!;
  await cache.write('scope', { messages: [message('u1', 'user'), msg], cursor: null, complete: true, revert: null }, () => true);
  const restored = await createNativeHistoryCache(storage).read('scope');
  const restoredSnap = restored?.messages[1]?.projectionInfo?.snapshot as { start?: string; end?: string; files?: string[]; fileCount?: number; filesTruncated?: boolean } | undefined;
  expect(restoredSnap?.start).toBe('sha1');
  expect(restoredSnap?.end).toBe('sha2');
  expect(restoredSnap?.files).toHaveLength(50);
  expect(restoredSnap?.fileCount).toBe(5000);
  expect(restoredSnap?.filesTruncated).toBe(true);
});

it('deduplicates tools, files, and contextRaw parts on disk, slims bulky settled skill/bash tools, stays v1 backward compatible, and skips redundant MRU index writes', async () => {
  const storage = storageFixture(), cache = createNativeHistoryCache(storage);
  const skillBody = 'S'.repeat(30_000), bashBody = 'B'.repeat(25_000), textBody = 'T'.repeat(8_000);
  const raw = {
    id: 'msg-dedup',
    type: 'assistant',
    time: { created: 1, completed: 2 },
    tokens: { input: 1000, output: 200 },
    parts: [
      { id: 't1', type: 'text', text: textBody },
      { id: 'sk1', type: 'tool', tool: 'skill', state: { status: 'completed', title: 'yuri', output: skillBody } },
      { id: 'sh1', type: 'tool', tool: 'bash', state: { status: 'completed', title: 'ls', output: bashBody } },
      { id: 'ed1', type: 'tool', tool: 'edit', state: { status: 'completed', title: 'a.ts', output: 'E'.repeat(20_000) } },
    ],
  };
  const msg = messageFrom(raw)!;
  await cache.write('scope', { messages: [message('u1', 'user'), msg], cursor: null, complete: true, revert: null }, () => true);

  const slot = [...storage.values.keys()].find(name => name.includes(':record:'))!;
  const rawDisk = storage.values.get(slot)!;
  // Bulky settled skill/bash are slimmed on disk; edit stays inline but written only once (not 3x).
  expect(rawDisk).not.toContain(skillBody);
  expect(rawDisk).not.toContain(bashBody);
  expect(rawDisk.split('E'.repeat(20_000)).length - 1).toBe(1);
  // Text body is written only once (deduplicated from both message.text and contextRaw.parts).
  expect(rawDisk.split(textBody).length - 1).toBe(1);

  const cold = createNativeHistoryCache(storage);
  const writesBeforeRead = storage.setItem.mock.calls.length;
  const restored = (await cold.read('scope'))!;
  // Already MRU entry: read() skips redundant index rewrite.
  expect(storage.setItem.mock.calls.length).toBe(writesBeforeRead);

  const m = restored.messages[1]!;
  expect(m.tools.map(t => t.id)).toEqual(['sk1', 'sh1', 'ed1']);
  expect(m.tools[0]!.slim).toBe(true);
  expect(m.tools[1]!.slim).toBe(true);
  expect(m.tools[2]!.slim).toBeUndefined();
  expect(m.tools[2]).toBe(m.content![3]);
  // contextRaw.parts restores exact structure (text without injected ordinal + shared tool refs).
  const restoredParts = m.contextRaw!.parts as Array<Record<string, unknown>>;
  expect(restoredParts).toHaveLength(4);
  expect(restoredParts[0]).toEqual({ id: 't1', type: 'text', text: textBody });
  expect('ordinal' in restoredParts[0]!).toBe(false);
  expect(restoredParts[3]).toBe(m.content![3]);

  // Legacy v1 record without derivedToolsIDs / compactRaw still reads identically.
  const legacyRaw = JSON.stringify({
    version: 1,
    key: 'legacy',
    snapshot: { messages: [message('legacy-1')], cursor: null, complete: true, revert: null },
  });
  const legacySlot = 'nsh:history-cache:v1:record:legacy-slot';
  storage.values.set(legacySlot, legacyRaw);
  const idx = JSON.parse(storage.values.get('nsh:history-cache:v1:index')!);
  idx.entries.unshift({ key: 'legacy', slot: legacySlot, bytes: legacyRaw.length });
  storage.values.set('nsh:history-cache:v1:index', JSON.stringify(idx));
  const legacyRestored = await createNativeHistoryCache(storage).read('legacy');
  expect(legacyRestored?.messages[0]?.id).toBe('legacy-1');
});

it('invalidateMatching cancels delayed/in-flight writes, purges matching memory and disk records, and leaves unrelated scopes intact', async () => {
  vi.useFakeTimers();
  try {
    const storage = storageFixture();
    const cache = createNativeHistoryCache(storage, undefined, { durableDelay: 1000 });
    const kAcc1a = JSON.stringify(['__yuri_swarm_mobile__', 'acc-1#m1', 'dev-a', 'gw-a', 's1', 1]);
    const kAcc1b = JSON.stringify(['__yuri_swarm_mobile__', 'acc-1#m2', 'dev-a', 'gw-a', 's2', 1]);
    const kAcc2 = JSON.stringify(['__yuri_swarm_mobile__', 'acc-2#m1', 'dev-a', 'gw-a', 's1', 1]);

    const w1 = cache.write(kAcc1a, snapshot('acc1-committed'), () => true);
    const w2 = cache.write(kAcc2, snapshot('acc2-committed'), () => true);
    cache.flushDurable();
    await Promise.all([w1, w2]);

    // Queue a delayed write for acc-1 that has not hit disk yet.
    const pendingAcc1 = cache.write(kAcc1b, snapshot('acc1-pending'), () => true);
    expect(cache.peek(kAcc1b)?.messages[0]?.id).toBe('acc1-pending');

    // Immediately invalidate all acc-1 records (both committed disk and pending delayed write).
    await cache.invalidateMatching(k => k.includes('acc-1#m'));
    await vi.advanceTimersByTimeAsync(1000);
    await pendingAcc1;

    expect(cache.peek(kAcc1a)).toBeUndefined();
    expect(cache.peek(kAcc1b)).toBeUndefined();
    expect(cache.peek(kAcc2)?.messages[0]?.id).toBe('acc2-committed');

    const cold = createNativeHistoryCache(storage);
    expect(await cold.read(kAcc1a)).toBeUndefined();
    expect(await cold.read(kAcc1b)).toBeUndefined();
    expect((await cold.read(kAcc2))?.messages[0]?.id).toBe('acc2-committed');

    // Re-authorization under acc-1 can write again cleanly.
    const reAuth = cache.write(kAcc1a, snapshot('acc1-reauth'), () => true);
    cache.flushDurable();
    await reAuth;
    expect((await createNativeHistoryCache(storage).read(kAcc1a))?.messages[0]?.id).toBe('acc1-reauth');
  } finally {
    vi.useRealTimers();
  }
});
