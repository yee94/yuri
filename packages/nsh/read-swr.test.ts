import { expect, test, vi } from 'vitest';
import { createReadSWR } from './read-swr';

test('a retained validation uses its original time and scope', () => {
  let now = 100, scope = 'original';
  const swr = createReadSWR(() => scope, 10, () => now);
  swr.markFresh(95);
  expect(swr.isFresh()).toBe(true);
  now = 105;
  expect(swr.isFresh()).toBe(false);
  now = 94;
  expect(swr.isFresh()).toBe(false);
  now = 100;
  scope = 'replacement';
  expect(swr.isFresh()).toBe(false);
});

test('revisits reuse success until expiry and explicit refresh bypasses freshness', async () => {
  let now = 0, value = ['previous'];
  const swr = createReadSWR(() => 'host', 10, () => now);
  const read = vi.fn(async () => { value = []; return true; });
  await swr.load(read, false);
  expect(value).toEqual([]);
  await swr.load(read, false);
  expect(read).toHaveBeenCalledTimes(1);
  now = 10;
  await swr.load(read, false);
  await swr.load(read);
  expect(read).toHaveBeenCalledTimes(3);
  const fail = vi.fn(async () => false);
  await swr.load(fail);
  expect(value).toEqual([]);
  await swr.load(read, false);
  expect(read).toHaveBeenCalledTimes(4);
});

test('an invalidation during a read schedules exactly one follow-up for concurrent callers', async () => {
  const pending = Promise.withResolvers<boolean>();
  const swr = createReadSWR(() => 'host');
  const read = vi.fn(async () => true).mockImplementationOnce(() => pending.promise);
  const first = swr.load(read);
  expect(swr.load(read)).toBe(first);
  await Promise.resolve();
  swr.invalidate();
  const next = swr.load(read, false);
  expect(swr.load(read)).toBe(next);
  pending.resolve(true);
  await next;
  await swr.load(read, false);
  expect(read).toHaveBeenCalledTimes(2);
});

test('multiple invalidations during an in-flight read invoke the latest queued callback instead of a stale one', async () => {
  const pending = Promise.withResolvers<boolean>();
  const swr = createReadSWR(() => 'host');
  let revision = 0;
  const ranRevisions: number[] = [];
  const makeRead = (requestedRevision: number) =>
    vi.fn(async () => {
      if (requestedRevision === 0) return pending.promise;
      if (revision !== requestedRevision) return false;
      ranRevisions.push(requestedRevision);
      return true;
    });

  const first = swr.load(makeRead(0), false);
  await Promise.resolve();

  // First invalidation (e.g. native voiceSettings.changed) queues rev 1
  swr.invalidate();
  revision = 1;
  const queued1 = swr.load(makeRead(1), false);

  // Second invalidation (e.g. SSE yuri:speech-settings-changed) before flight settles queues rev 2
  swr.invalidate();
  revision = 2;
  const queued2 = swr.load(makeRead(2), false);
  expect(queued2).toBe(queued1);

  pending.resolve(true);
  await queued2;
  expect(ranRevisions).toEqual([2]);
  expect(swr.isFresh()).toBe(true);
});

test.each(['suspend', 'scope'] as const)('a read and its queued follow-up retire on %s', async boundary => {
  let scope = 'original';
  const pending = Promise.withResolvers<void>();
  const swr = createReadSWR(() => scope);
  const publish = vi.fn();
  const read = vi.fn(async (current: () => boolean) => {
    await pending.promise;
    if (current()) publish();
    return current();
  });
  const first = swr.load(read);
  await Promise.resolve();
  swr.invalidate();
  const next = swr.load(read);
  if (boundary === 'suspend') swr.suspend();
  else scope = 'new authorization';
  const replacement = vi.fn(async () => true);
  await swr.load(replacement, false);
  pending.resolve();
  await Promise.all([first, next]);
  await swr.load(replacement, false);
  expect(read).toHaveBeenCalledTimes(1);
  expect(publish).not.toHaveBeenCalled();
  expect(replacement).toHaveBeenCalledTimes(1);
});
