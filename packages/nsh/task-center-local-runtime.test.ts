import { afterEach, expect, it, vi } from 'vitest';
import type { createTestNshRuntime } from './kit/test-signals';
import * as nsh from 'nsh';
import { publishModelDownloads, voiceLocalModels } from './settings-voice-models-core';
import { createLocalTasks } from './task-center-local';

const runtime = nsh as unknown as ReturnType<typeof createTestNshRuntime>;
const lease = runtime.signal({ hostID: 'local', lease: 'first' });
const request = vi.fn();
vi.mock('nsh', async () => {
  const { createTestNshRuntime } = await import('./kit/test-signals');
  return createTestNshRuntime();
});
vi.mock('./settings-client-update', () => ({ clientDownloadSnapshot: () => null, retryClientDownload: () => false }));
vi.mock('./desktop-host-update', () => ({ hostDownloadSnapshot: () => null }));
vi.mock('./state', () => ({
  resolveActiveHostRuntime: () => ({
    runtimeScope: lease, online: () => true,
    captureHostOperation() {
      const scope = lease();
      return { scope, current: () => scope === lease(), request };
    },
  }),
}));
const model = { id: voiceLocalModels[0].id, installed: false, downloading: true, downloadProgress: 20, downloadError: null };
const status = (patch: Partial<typeof model>) => ({ provider: 'local', models: [{ ...model, ...patch }], ttsModels: [] });

afterEach(() => {
  runtime.disposeAll();
  request.mockReset();
  vi.useRealTimers();
});

it('reuses the active voice settings stream and only takes over a running transfer when necessary', async () => {
  vi.useFakeTimers();
  const local = createLocalTasks();
  await vi.advanceTimersByTimeAsync(5000);
  expect(request).not.toHaveBeenCalled();
  publishModelDownloads(lease(), [model]);
  await vi.advanceTimersByTimeAsync(2000);
  publishModelDownloads(lease(), [{ ...model, downloadProgress: 61 }]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(local.tasks()[0].progress?.completed).toBe(61);
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValue(status({ installed: true, downloading: false, downloadProgress: 100 }));
  await vi.advanceTimersByTimeAsync(15000);
  expect(request).toHaveBeenCalledTimes(1);
  expect(local.tasks()[0].state).toBe('completed');
});

it('rejects stale authority and never retries a voice download which has already started', async () => {
  vi.useFakeTimers();
  const local = createLocalTasks();
  const old = lease();
  publishModelDownloads(old, [{ ...model, downloading: false, downloadError: 'offline' }]);
  const failed = local.tasks()[0];
  request.mockResolvedValue(status({ downloading: true }));
  expect(await local.command(failed, 'retry')).toBe(false);
  expect(request.mock.calls.filter(args => args[1] === 'POST')).toHaveLength(0);
  lease.set({ hostID: 'local', lease: 'second' });
  publishModelDownloads(old, [model]);
  expect(local.tasks()).toEqual([]);
  expect(await local.command(failed, 'retry')).toBe(false);
});
