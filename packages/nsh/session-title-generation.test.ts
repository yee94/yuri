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

afterEach(() => {
  hoisted.rt?.disposeAll();
  vi.useRealTimers();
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
