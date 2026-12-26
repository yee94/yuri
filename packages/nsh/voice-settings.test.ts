import { afterEach, describe, expect, it, vi } from 'vitest';

type Reaction = { run: () => void; dependencies: Set<Set<Reaction>>; disposed: boolean };

function createReactiveRuntime() {
  let tracking: Reaction | undefined;
  let flushing = false;
  const queue = new Set<Reaction>();
  const disposers: Array<() => void> = [];

  const flushQueue = () => {
    if (flushing) return;
    flushing = true;
    try {
      while (queue.size) {
        const next = queue.values().next().value!;
        queue.delete(next);
        if (!next.disposed) next.run();
      }
    } finally {
      flushing = false;
    }
  };

  const untracked = <T>(work: () => T): T => {
    const prev = tracking;
    tracking = undefined;
    try {
      return work();
    } finally {
      tracking = prev;
    }
  };

  function signal<T>(initial: T) {
    let value = initial;
    const deps = new Set<Reaction>();
    const read = () => {
      if (tracking) {
        deps.add(tracking);
        tracking.dependencies.add(deps);
      }
      return value;
    };
    const set = (next: T) => {
      if (Object.is(value, next)) return;
      value = next;
      for (const reaction of deps) queue.add(reaction);
      flushQueue();
    };
    return Object.assign(read, { set });
  }

  function effect(work: () => void) {
    const reaction: Reaction = {
      dependencies: new Set(),
      disposed: false,
      run() {
        for (const deps of reaction.dependencies) deps.delete(reaction);
        reaction.dependencies.clear();
        const prev = tracking;
        tracking = reaction;
        try {
          work();
        } finally {
          tracking = prev;
        }
      },
    };
    disposers.push(() => {
      reaction.disposed = true;
      for (const deps of reaction.dependencies) deps.delete(reaction);
    });
    reaction.run();
  }

  return {
    signal,
    effect,
    untracked,
    dispose() {
      for (const stop of disposers.splice(0)) stop();
    },
  };
}

const reactive = createReactiveRuntime();
const invalidateTicketsSpy = vi.fn();
let hostResponse: (remote?: { hostId: string }) => Promise<unknown> | unknown = () => ({});
let activeScope = { hostID: 'host-a', lease: 'lease-a' };

vi.mock('nsh', () => ({
  signal: reactive.signal,
  effect: reactive.effect,
  untracked: reactive.untracked,
}));

vi.mock('./asr-direct-runner', () => ({
  invalidateDirectAsrTickets: (...args: unknown[]) => invalidateTicketsSpy(...args),
}));

vi.mock('./state', () => ({
  resolveActiveHostRuntime: () => null,
  captureHostOperation: (remote?: { hostId: string }) => {
    const captured = activeScope;
    return {
      scope: captured,
      current: () => captured === activeScope,
      request: async () => hostResponse(remote),
    };
  },
}));

const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

describe('voice-settings', () => {
  it('isolates dictation and playback for two remote machines sharing one Hub lease', async () => {
    const mod = await import('./voice-settings');
    activeScope = { hostID: 'shared-hub', lease: 'same-lease' };
    const a = { hubId: 'hub', hostId: 'a', instanceId: 'first', scopeGeneration: '1' };
    const b = { ...a, hostId: 'b', instanceId: 'second' };
    const read = vi.fn((remote?: { hostId: string }) => ({
      sttProvider: 'volcengine', dictationEnabled: remote?.hostId === 'a', configured: true,
      voiceProvider: 'volcengine', ttsInputMode: 'sanitized', showMessageTTSButtons: remote?.hostId === 'b',
    }));
    hostResponse = read;
    const local = mod.observeNativeVoiceSettings(() => activeScope);
    const first = mod.observeNativeVoiceSettings(() => activeScope, () => a);
    const second = mod.observeNativeVoiceSettings(() => activeScope, () => b);
    mod.observeNativeVoiceSettings(() => activeScope, () => ({ ...a }));
    await flush();
    expect(read).toHaveBeenCalledTimes(3);
    expect(local()).toMatchObject({ dictation: null, playback: { visible: false } });
    expect(first()).toMatchObject({ dictation: 'volcengine', playback: { visible: false } });
    expect(second()).toMatchObject({ dictation: null, playback: { visible: true } });
  });

  afterEach(() => {
    reactive.dispose();
    invalidateTicketsSpy.mockClear();
  });

  it('survives back-to-back invalidations during an in-flight read without getting stuck on the old provider', async () => {
    const mod = await import('./voice-settings');
    activeScope = { hostID: 'host-double', lease: 'lease-1' };
    const scopeSignal = reactive.signal(activeScope);

    const firstRead = deferred<unknown>();
    let reads = 0;
    hostResponse = () => {
      reads += 1;
      if (reads === 1) return firstRead.promise;
      return {
        dictationEnabled: true,
        sttProvider: 'plugin:yuri-plugin-free-asr:doubao',
        sttProviders: [
          { id: 'plugin:yuri-plugin-free-asr:wetype', available: true, configured: true },
          { id: 'plugin:yuri-plugin-free-asr:doubao', available: true, configured: true },
        ],
      };
    };

    const voice = mod.observeNativeVoiceSettings(scopeSignal);
    await flush();
    expect(reads).toBe(1);

    // Simulate PUT /api/voice/settings triggering BOTH native voiceSettings.changed
    // AND Gateway SSE yuri:speech-settings-changed while the initial read is still in-flight.
    mod.invalidateNativeVoiceSettings();
    mod.invalidateNativeVoiceSettings();

    firstRead.resolve({
      dictationEnabled: true,
      sttProvider: 'plugin:yuri-plugin-free-asr:wetype',
      sttProviders: [
        { id: 'plugin:yuri-plugin-free-asr:wetype', available: true, configured: true },
      ],
    });
    await flush();

    expect(reads).toBe(2);
    expect(voice()?.dictation).toBe('plugin:yuri-plugin-free-asr:doubao');
    expect(voice()?.dictationConfigured).toBe(true);
  });

  it('publishNativeVoiceSettings synchronously updates the provider, invalidates tickets, and fences stale in-flight reads', async () => {
    const mod = await import('./voice-settings');
    activeScope = { hostID: 'host-publish', lease: 'lease-1' };
    const scopeSignal = reactive.signal(activeScope);

    const staleRead = deferred<unknown>();
    hostResponse = () => staleRead.promise;

    const voice = mod.observeNativeVoiceSettings(scopeSignal);
    await flush();

    invalidateTicketsSpy.mockClear();
    const published = mod.publishNativeVoiceSettings(activeScope, {
      dictationEnabled: true,
      sttProvider: 'plugin:yuri-plugin-free-asr:doubao',
      sttProviders: [
        { id: 'plugin:yuri-plugin-free-asr:doubao', available: true, configured: true },
      ],
    });

    expect(invalidateTicketsSpy).toHaveBeenCalledTimes(1);
    expect(published?.dictation).toBe('plugin:yuri-plugin-free-asr:doubao');
    expect(voice()?.dictation).toBe('plugin:yuri-plugin-free-asr:doubao');

    // Late resolution of the older read must NOT roll the provider back to wetype.
    staleRead.resolve({
      dictationEnabled: true,
      sttProvider: 'plugin:yuri-plugin-free-asr:wetype',
    });
    await flush();
    expect(voice()?.dictation).toBe('plugin:yuri-plugin-free-asr:doubao');
  });

  it('refreshNativeVoiceSettings fetches authoritative settings and isVoiceSettingsChangedError recognizes both wire codes', async () => {
    const mod = await import('./voice-settings');
    expect(mod.isVoiceSettingsChangedError(new Error('asr_direct_ticket_failed:speech_settings_changed'))).toBe(true);
    expect(mod.isVoiceSettingsChangedError(new Error('settingsChanged'))).toBe(true);
    expect(mod.isVoiceSettingsChangedError('speech_settings_changed')).toBe(true);
    expect(mod.isVoiceSettingsChangedError(new Error('voice_recognition_unavailable'))).toBe(false);

    const scope = { hostID: 'host-refresh', lease: 'lease-1' };
    const refreshed = await mod.refreshNativeVoiceSettings({
      scope,
      current: () => true,
      request: async () => ({
        dictationEnabled: true,
        sttProvider: 'plugin:yuri-plugin-free-asr:doubao',
        sttProviders: [
          { id: 'plugin:yuri-plugin-free-asr:doubao', available: true, configured: true },
        ],
      }),
    });
    expect(refreshed?.dictation).toBe('plugin:yuri-plugin-free-asr:doubao');
    expect(invalidateTicketsSpy).toHaveBeenCalled();
  });
});
