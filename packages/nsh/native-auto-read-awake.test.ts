import { expect, test, vi } from 'vitest';
import { createNativeAutoReadAwake } from './native-auto-read-awake';

function deferred() {
  let resolve!: (held: boolean) => void;
  const promise = new Promise<boolean>(yes => { resolve = yes; });
  return { promise, resolve };
}
test('one speech-owned awake request per lifecycle edge, never per token or playing-message change', async () => {
  const awake = vi.fn(async (enabled: boolean) => enabled);
  const owner = createNativeAutoReadAwake({ awake, changed: () => {} });
  owner.update(true, 'host/a');
  for (let index = 0; index < 100; index++) owner.update(true, 'host/a');
  await Promise.resolve();
  expect(awake.mock.calls).toEqual([[true]]);
  expect(owner.state()).toBe('held');
  owner.update(false, 'host/a'); await Promise.resolve();
  expect(awake.mock.calls).toEqual([[true], [false]]);
  await owner.dispose(); expect(awake).toHaveBeenCalledTimes(2);
});

test('unsupported stays in state without retrying; scope switch and disposal release the same owner', async () => {
  const awake = vi.fn(async () => false);
  const owner = createNativeAutoReadAwake({ awake, changed: () => {} });
  owner.update(true, 'host/a'); await Promise.resolve();
  expect(owner.state()).toBe('unsupported');
  for (let index = 0; index < 100; index++) owner.update(true, 'host/a');
  expect(awake).toHaveBeenCalledTimes(1);
  owner.update(true, 'host/b'); await Promise.resolve();
  expect(awake.mock.calls).toEqual([[true], [false], [true]]);
  await owner.dispose();
  expect(awake.mock.calls).toEqual([[true], [false], [true], [false]]);
});

test('late acquisition settlement after hiding never revives state for an old scope', async () => {
  const pending = deferred();
  const awake = vi.fn(async (enabled: boolean) => enabled ? pending.promise : false);
  const owner = createNativeAutoReadAwake({ awake, changed: () => {} });
  owner.update(true, 'host/a'); owner.update(false, 'host/a');
  pending.resolve(false); await Promise.resolve(); await Promise.resolve();
  expect(owner.state()).toBe('idle');
  expect(awake.mock.calls).toEqual([[true], [false]]);
});

test('transport failure is recorded without stopping or retrying speech, and cleanup failures reject', async () => {
  const awake = vi.fn(async (_enabled: boolean) => { throw new Error('Synthetic awake failure'); });
  const owner = createNativeAutoReadAwake({ awake, changed: () => {} });
  owner.update(true, 'host/a');
  await vi.waitFor(() => expect(owner.state()).toBe('error'));
  for (let index = 0; index < 100; index++) owner.update(true, 'host/a');
  expect(awake).toHaveBeenCalledTimes(1);
  await expect(owner.dispose()).rejects.toThrow('Synthetic awake failure');
  expect(awake.mock.calls).toEqual([[true], [false]]);
});
