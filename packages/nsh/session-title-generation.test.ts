import { afterEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  rt: null as ReturnType<typeof import('./kit/test-signals').createTestNshRuntime> | null,
}));

vi.mock('nsh', async () => {
  const { createTestNshRuntime } = await import('./kit/test-signals');
  const rt = createTestNshRuntime();
  hoisted.rt = rt;
  return {
    signal: rt.signal,
    computed: rt.computed,
    effect: rt.effect,
    untracked: rt.untracked,
    cleanup: rt.cleanup,
  };
});

import { createSessionTitleGeneratingSignal } from './session-title-generation';
import { followRemoteSmartSessionTitle } from './session-title-actions';

afterEach(() => {
  hoisted.rt?.disposeAll();
  vi.useRealTimers();
});

describe('remote smart title confirmation', () => {
  const session = { id: 'remote title', directory: '/remote/worktree' };

  it('reads only the selected session until its request settles, then refreshes once', async () => {
    vi.useFakeTimers();
    const request = vi.fn()
      .mockResolvedValueOnce({ data: { id: session.id, metadata: { yuri: { titleRefresh: { requestedAt: 1 } } } } })
      .mockResolvedValueOnce({ data: { id: session.id, title: 'Generated title' } });
    const refresh = vi.fn();
    followRemoteSmartSessionTitle({ request, current: () => true, signal: new AbortController().signal }, session, 1, refresh);

    await vi.advanceTimersByTimeAsync(2000);
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/session/remote%20title?directory=%2Fremote%2Fworktree');
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(request).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('ignores a session response received after the Host lane is retired', async () => {
    vi.useFakeTimers();
    const lane = new AbortController();
    let resolve!: (value: unknown) => void;
    const request = vi.fn(() => new Promise(done => { resolve = done; }));
    const refresh = vi.fn();
    followRemoteSmartSessionTitle({ request, current: () => true, signal: lane.signal }, session, 1, refresh);

    await vi.advanceTimersByTimeAsync(2000);
    lane.abort();
    resolve({ data: { id: session.id, title: 'Old Host title' } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(request).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('createSessionTitleGeneratingSignal', () => {
  it('activates on unexpired generationExpiresAt, expires automatically at deadline, and re-arms on retry', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);

    const metadata = hoisted.rt!.signal<Record<string, unknown> | undefined>(undefined);
    const generating = createSessionTitleGeneratingSignal(metadata);

    expect(generating()).toBe(false);

    // Persisted isGenerating without valid deadline never shimmers.
    metadata.set({ yuri: { titleRefresh: { isGenerating: true } } });
    expect(generating()).toBe(false);

    // Active generation shimmers until its deadline elapses.
    const firstDeadline = Date.now() + 5_000;
    metadata.set({ yuri: { titleRefresh: { isGenerating: true, generationExpiresAt: firstDeadline } } });
    expect(generating()).toBe(true);

    vi.advanceTimersByTime(4_999);
    expect(generating()).toBe(true);

    vi.advanceTimersByTime(1);
    expect(generating()).toBe(false);

    // Retry with a fresh deadline re-arms shimmer and stops immediately when cleared.
    const retryDeadline = Date.now() + 10_000;
    metadata.set({ yuri: { titleRefresh: { isGenerating: true, generationExpiresAt: retryDeadline } } });
    expect(generating()).toBe(true);

    metadata.set({ yuri: { titleRefresh: {} } });
    expect(generating()).toBe(false);
  });
});
