import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeAssistantTps, nativeReasoningPresentation } from './chat-preferences-core';
import { nativeDensityScale } from './native-density';

const harness = vi.hoisted(() => ({
  lifecycle: 'active', connection: { id: 'one', url: 'https://one.example' } as { id: string; url: string } | null,
  epoch: 1, effects: [] as Array<() => void | (() => void)>, effectStops: [] as Array<() => void>,
  cleanups: [] as Array<() => void>, listeners: new Map<string, Set<(payload: unknown) => void>>(),
  disk: new Map<string, string>(), write: vi.fn(), request: vi.fn(), native: vi.fn(), setColorScheme: vi.fn(), setTheme: vi.fn(), scheme: 'dark',
  platform: { os: 'ios' } as { os: string; desktop?: boolean },
  activeHostRuntime: null as null | {
    connection: () => { id: string; url: string } | null;
    runtimeScope: () => { hostID: string; lease: string } | null;
    epoch: () => number;
    captureHostRequest: () => typeof harness.request;
  },
  readers: [] as Array<{ scope: { hostID: string; lease: string }; send: (path: string, method?: string, body?: unknown) => Promise<unknown> }>,
}));
vi.mock('nsh', () => {
  type Reaction = { run: () => void; dependencies: Set<Set<Reaction>> };
  let tracking: Reaction | undefined, flushing = false;
  const queue = new Set<Reaction>();
  const untracked = <T>(work: () => T) => { const previous = tracking; tracking = undefined; try { return work(); } finally { tracking = previous; } };
  function signal<T>(initial: T) {
    let value = initial;
    const observers = new Set<Reaction>();
    return Object.assign(() => { if (tracking) { observers.add(tracking); tracking.dependencies.add(observers); } return value; }, {
      set(next: T) {
        if (Object.is(value, next)) return;
        value = next; observers.forEach(observer => queue.add(observer));
        if (flushing) return;
        flushing = true; let turns = 0;
        try { while (queue.size) { if (++turns > 100) throw new Error('Appearance fixture reaction loop'); const reaction = queue.values().next().value!; queue.delete(reaction); reaction.run(); } }
        finally { flushing = false; }
      },
    });
  }
  function effect(work: () => void | (() => void)) {
    let stop: void | (() => void);
    const reaction: Reaction = { dependencies: new Set(), run() {
      stop?.(); stop = undefined;
      reaction.dependencies.forEach(observers => observers.delete(reaction)); reaction.dependencies.clear();
      const previous = tracking; tracking = reaction;
      try { stop = work(); } finally { tracking = previous; }
    } };
    harness.effects.push(reaction.run);
    harness.effectStops.push(() => { stop?.(); stop = undefined; });
    harness.cleanups.push(() => { stop?.(); stop = undefined; reaction.dependencies.forEach(observers => observers.delete(reaction)); queue.delete(reaction); });
    reaction.run();
  }
  return {
  signal, computed: <T>(read: () => T) => () => read(), get platform() { return harness.platform; },
  Storage: { getItem: async (key: string) => harness.disk.get(key) ?? null, setItem: harness.write },
  lifecycle: () => harness.lifecycle, colorScheme: () => harness.scheme, setColorScheme: harness.setColorScheme, setTheme: harness.setTheme,
  untracked, effect,
  cleanup: (work: () => void) => harness.cleanups.push(work),
  host: { on: (name: string, work: (payload: unknown) => void) => {
    const listeners = harness.listeners.get(name) ?? new Set(); listeners.add(work); harness.listeners.set(name, listeners);
    return () => { listeners.delete(work); };
  } },
}; });
vi.mock('./runtime', () => ({ request: harness.request, native: harness.native, bindRequest: (scope: { hostID: string; lease: string } | null) => {
  if (!scope || scope.hostID !== harness.connection?.id || scope.lease !== `lease-${harness.epoch}`) throw new Error('Appearance fixture scope not admitted');
  const send = async (path: string, method?: string, body?: unknown): Promise<unknown> => {
    if (scope.hostID !== harness.connection?.id || scope.lease !== `lease-${harness.epoch}`) throw new Error('Retired appearance fixture lease');
    return method === undefined ? harness.request(path) : harness.request(path, method, body);
  };
  harness.readers.push({ scope, send });
  return send;
} }));
vi.mock('./state', () => ({ app: { connection: () => harness.connection, runtimeScope: () => harness.connection ? { hostID: harness.connection.id, lease: `lease-${harness.epoch}` } : null }, epoch: () => harness.epoch, captureHostRequest: () => harness.request, resolveActiveHostRuntime: () => harness.activeHostRuntime }));
vi.mock('nsh/base', () => ({ Button: () => null }));
vi.mock('./i18n', () => ({ t: (key: string) => key }));
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };
const emit = (type: string, key = 'global') => {
  for (const listener of harness.listeners.get('runtime.event') ?? []) listener({ key, data: JSON.stringify({ type }) });
};
function rerun() {
  harness.effectStops.forEach(stop => stop()); harness.effectStops = [];
  for (const effect of harness.effects) { const stop = effect(); if (stop) harness.effectStops.push(stop); }
}
beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers();
  harness.lifecycle = 'active'; harness.connection = { id: 'one', url: 'https://one.example' }; harness.epoch = 1; harness.activeHostRuntime = null;
  harness.effects = []; harness.effectStops = []; harness.cleanups = []; harness.listeners.clear();
  harness.readers = [];
  harness.disk.clear();
  harness.write.mockReset().mockImplementation(async (key: string, value: string) => { harness.disk.set(key, value); });
  harness.request.mockReset().mockResolvedValue({ themeId: 'jetbrains-dark', themeVariant: 'dark', uiFont: 'system', monoFont: 'system-mono', fontSize: 125, timeFormatPreference: '24h' });
  harness.native.mockReset().mockImplementation(async (name) => name === 'appearance.reset' ? { revision: 1 } : { uiFontFamily: 'system-ui', monoFontFamily: 'monospace', assistantFontFamilies: { light: 'JetBrains Mono', dark: 'JetBrains Mono' }, unsupportedFonts: [] });
  harness.setColorScheme.mockReset();
  harness.setTheme.mockReset();
  harness.platform = { os: 'ios' };
});
afterEach(async () => {
  harness.effectStops.forEach(stop => stop()); harness.cleanups.forEach(stop => stop()); await flush(); vi.useRealTimers();
});

describe('NativeAppearanceSync root integration', () => {
  it('adopts native font completion without settings reads, palette apply or stale Host/ticket adoption', async () => {
    const projection = { uiFontFamily: 'system-ui', monoFontFamily: 'monospace', assistantFontFamilies: { light: 'system-ui', dark: 'system-ui' }, unsupportedFonts: [], fontRevision: 1, fontTicket: 2, fontStatus: 'loading' };
    harness.native.mockImplementation(async name => name === 'appearance.reset' ? { revision: 1 } : projection);
    const appearance = await import('./appearance'); appearance.NativeAppearanceSync(); await flush();
    const prior = appearance.nativeAppearance.current()!, reads = harness.request.mock.calls.length, applies = harness.native.mock.calls.length;
    const event = { ...projection, hostID: 'one', uiFontFamily: 'Inter', fontStatus: 'ready', cssVars: { dark: { background: 'poison' } } };
    const send = (payload: unknown) => harness.listeners.get('appearance.fonts')?.forEach(listener => listener(payload));
    send({ ...event, fontTicket: 1 }); expect(appearance.nativeAppearance.current()).toBe(prior);
    send({ ...event, hostID: 'other' }); expect(appearance.nativeAppearance.current()).toBe(prior);
    send(event); const next = appearance.nativeAppearance.current()!;
    expect(next.uiFontFamily).toBe('Inter'); expect(next.cssVars).toBe(prior.cssVars);
    for (let i = 0; i < 200; i++) send(event);
    expect(appearance.nativeAppearance.current()).toBe(next);
    expect(harness.request).toHaveBeenCalledTimes(reads); expect(harness.native).toHaveBeenCalledTimes(applies);
    harness.lifecycle = 'background'; send({ ...event, uiFontFamily: 'Late Background' });
    expect(appearance.nativeAppearance.current()).toBe(next);
  });
  it('joins an early native retry completion after its new ticket response without re-reading or replaying palette', async () => {
    const projection = { uiFontFamily: 'system-ui', monoFontFamily: 'monospace', assistantFontFamilies: { light: 'system-ui', dark: 'system-ui' }, unsupportedFonts: [], fontRevision: 1, fontTicket: 2, fontStatus: 'failed' };
    harness.native.mockImplementation(async name => name === 'appearance.reset' ? { revision: 1 } : projection);
    const appearance = await import('./appearance'); appearance.NativeAppearanceSync(); await flush();
    const prior = appearance.nativeAppearance.current()!;
    harness.request.mockClear(); harness.native.mockClear();
    harness.native.mockImplementation(async name => {
      expect(name).toBe('appearance.fonts.retry');
      harness.listeners.get('appearance.fonts')?.forEach(listener => listener({ ...projection, hostID: 'one', fontTicket: 3, fontStatus: 'ready', uiFontFamily: 'Inter' }));
      return { ...projection, hostID: 'one', fontTicket: 3, fontStatus: 'loading' };
    });
    await appearance.retryNativeAppearanceFonts();
    expect(appearance.nativeAppearance.current()).toMatchObject({ fontTicket: 3, fontStatus: 'ready', uiFontFamily: 'Inter' });
    expect(appearance.nativeAppearance.current()?.cssVars).toBe(prior.cssVars);
    expect(harness.request).not.toHaveBeenCalled(); expect(harness.native).toHaveBeenCalledTimes(1);
  });
  it('tracks canonical density dependencies through computed without subscribing untracked feedback or issuing reads', async () => {
    const appearance = await import('./appearance');
    const { effect, untracked } = await import('nsh');
    appearance.NativeAppearanceSync(); await flush();
    const scales: number[] = [];
    effect(() => { scales.push(appearance.nativeDensity().scale); untracked(() => appearance.nativeAppearance.error()); });
    const normal = nativeDensityScale(100, 'ios'), enlarged = nativeDensityScale(200, 'ios');
    expect(scales).toEqual([normal]);
    const prior = appearance.nativeAppearance.current()!;
    appearance.nativeAppearance.current.set({ ...prior, padding: 200 });
    expect(scales).toEqual([normal, enlarged]);
    appearance.nativeAppearance.error.set('feedback-only');
    expect(scales).toEqual([normal, enlarged]);
    appearance.nativeAppearance.current.set(prior);
    expect(scales).toEqual([normal, enlarged, normal]);
    expect(harness.request).toHaveBeenCalledExactlyOnceWith('/api/config/settings');
  });
  it('mounts one lifetime, maps native text styles, and performs zero work for input/token events', async () => {
    const appearance = await import('./appearance');
    appearance.NativeAppearanceSync(); await flush();
    expect(harness.request).toHaveBeenCalledExactlyOnceWith('/api/config/settings');
    expect(appearance.nativeAppearance.current()?.mode).toBe('dark');
    expect(appearance.nativeAppearance.current()).toMatchObject({ sessionGoalEnabled: true, showAssistantTps: true, collapsibleThinkingBlocks: true });
    expect(appearance.nativeAgentPaletteTokens()['--status-success']).toBe('#57965D');
    expect(appearance.nativeAgentPaletteTokens()['--syntax-type']).toBe('#A6BB77');
    expect(harness.native.mock.calls.find(([name]) => name === 'appearance.apply')?.[1]).not.toHaveProperty('agentAvatarTokens');
    for (const key of ['sessionGoalEnabled', 'showAssistantTps', 'collapsibleThinkingBlocks']) expect(harness.native.mock.calls.find(([name]) => name === 'appearance.apply')?.[1]).not.toHaveProperty(key);
    expect(appearance.nativeTimeFormat()).toBe('24h');
    expect(appearance.nativeChatTextStyle('user')).toEqual(expect.objectContaining({ fontSize: 18.75, fontFamily: 'system-ui', color: expect.stringMatching(/^#/) }));
    expect(appearance.nativeChatSurfaceStyle('user').backgroundColor).toBe(appearance.nativeAppearance.current()?.cssVars.dark['chat-user']);
    expect(() => appearance.NativeAppearanceSync()).toThrow('already mounted');
    for (let i = 0; i < 200; i++) {
      emit('message.part.delta', 'chat'); emit('message.updated', 'chat'); appearance.nativeChatTextStyle('composer');
      const snapshot = appearance.nativeAppearance.current();
      expect(nativeAssistantTps('24 tok/s', snapshot?.showAssistantTps)).toBe('24 tok/s');
      expect(nativeReasoningPresentation('> Thinking', snapshot?.collapsibleThinkingBlocks, false).collapsible).toBe(true);
    }
    await flush(); expect(harness.request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29_999); expect(harness.request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(harness.request).toHaveBeenCalledTimes(2);
    expect(harness.native.mock.calls.filter(([name]) => name === 'appearance.apply')).toHaveLength(1);
  });
  it('matches the corrected touch typography geometry: scaled body leading and fixed composer zoom floor', async () => {
    harness.request.mockResolvedValue({ themeId: 'jetbrains-dark', themeVariant: 'dark', fontSize: 105 });
    const appearance = await import('./appearance'); appearance.NativeAppearanceSync(); await flush();
    expect(appearance.nativeChatTextStyle('user')).toEqual(expect.objectContaining({ fontSize: 15.75, lineHeight: 25.59375 }));
    expect(appearance.nativeChatTextStyle('composer')).toEqual(expect.objectContaining({ fontSize: 16, lineHeight: 24 }));
    expect(appearance.nativeChatTextStyle('assistant')).toEqual(expect.objectContaining({ fontFamily: 'JetBrains Mono', fontSize: 15.75, lineHeight: 25.59375 }));
    expect(appearance.nativeChatTextStyle('user').fontFamily).toBe('system-ui');
    expect(appearance.nativeTimeFormat()).toBeNull();
    expect(harness.request).toHaveBeenCalledExactlyOnceWith('/api/config/settings');
  });
  it('pauses all settings work when hidden, revalidates resume/Host generation and coalesces reconnect bursts', async () => {
    const appearance = await import('./appearance'); appearance.NativeAppearanceSync(); await flush();
    const previous = appearance.nativeAppearance.current();
    harness.lifecycle = 'background'; rerun(); await flush();
    expect(appearance.nativeAppearance.current()).toBe(previous);
    const reads = harness.request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(90_000); expect(harness.request).toHaveBeenCalledTimes(reads);
    harness.lifecycle = 'active'; harness.connection = { id: 'two', url: 'https://two.example' }; harness.epoch++;
    rerun(); expect(appearance.nativeAppearance.current()).toBeNull(); await flush();
    expect(harness.native).toHaveBeenCalledWith('appearance.reset', { hostID: 'two' });
    for (let i = 0; i < 50; i++) emit('reconnected');
    await flush(); expect(harness.request).toHaveBeenCalledTimes(reads + 2);
    const prior = appearance.nativeAppearance.current()!, next = deferred<unknown>();
    harness.request.mockReturnValueOnce(next.promise);
    harness.epoch++; rerun(); expect(appearance.nativeAppearance.current()).toBe(prior); await flush();
    expect(appearance.nativeAppearance.current()?.cssVars).toBe(prior.cssVars);
    expect(harness.readers.at(-1)?.scope).toEqual({ hostID: 'two', lease: 'lease-3' });
    next.resolve({ themeId: 'jetbrains-dark', themeVariant: 'dark', fontSize: 150 }); await flush();
    expect(appearance.nativeAppearance.current()).toMatchObject({ fontSize: 150, sourceHost: { hostID: 'two', generation: 3 } });
  });
  it('same-Host lease renewal retains canonical prior after read failure, rejects old authority and ignores a late old read before explicit recovery', async () => {
    const appearance = await import('./appearance'); appearance.NativeAppearanceSync(); await flush();
    const prior = appearance.nativeAppearance.current()!, oldReader = harness.readers.at(-1)!, old = deferred<unknown>();
    harness.request.mockReturnValueOnce(old.promise);
    const pending = appearance.refreshNativeAppearance(); await flush();
    harness.request.mockRejectedValueOnce(new Error('renewed reader offline'));
    harness.epoch++; rerun();
    expect(appearance.nativeAppearance.current()).toBe(prior); await flush();
    expect(appearance.nativeAppearance.current()?.cssVars).toBe(prior.cssVars);
    expect(appearance.nativeAppearance.error()).toBe('renewed reader offline');
    expect(harness.readers.at(-1)?.scope).toEqual({ hostID: 'one', lease: 'lease-2' });
    const calls = harness.request.mock.calls.length;
    await expect(oldReader.send('/api/config/settings', 'PUT', { fontSize: 50 })).rejects.toThrow('Retired appearance fixture lease');
    expect(harness.request).toHaveBeenCalledTimes(calls);
    old.resolve({ themeId: 'nord-light', themeVariant: 'light', fontSize: 50 }); await pending; await flush();
    expect(appearance.nativeAppearance.current()?.cssVars).toBe(prior.cssVars);
    expect(appearance.nativeAppearance.current()?.fontSize).toBe(prior.fontSize);
    expect(appearance.nativeAppearance.error()).toBe('renewed reader offline');
    harness.request.mockResolvedValueOnce({ themeId: 'jetbrains-dark', themeVariant: 'dark', fontSize: 150 });
    await appearance.refreshNativeAppearance();
    expect(appearance.nativeAppearance.current()).toMatchObject({ fontSize: 150, sourceHost: { hostID: 'one', generation: 2 } });
    expect(appearance.nativeAppearance.error()).toBe('');
    expect(harness.request.mock.calls.filter(([, method]) => method === 'PUT')).toHaveLength(0);
  });
  it('switching Host clears the prior palette and a failed new reader cannot publish the old Host snapshot', async () => {
    const appearance = await import('./appearance'); appearance.NativeAppearanceSync(); await flush();
    const old = deferred<unknown>(); harness.request.mockReturnValueOnce(old.promise);
    const pending = appearance.refreshNativeAppearance(); await flush();
    harness.request.mockRejectedValueOnce(new Error('new Host offline'));
    harness.connection = { id: 'other', url: 'https://other.example' }; harness.epoch++; rerun();
    expect(appearance.nativeAppearance.current()).toBeNull(); await flush();
    expect(appearance.nativeAppearance.current()).toBeNull(); expect(appearance.nativeAppearance.error()).toBe('new Host offline');
    old.resolve({ themeId: 'nord-light', themeVariant: 'light' }); await pending;
    expect(appearance.nativeAppearance.current()).toBeNull(); expect(appearance.nativeAppearance.error()).toBe('new Host offline');
    await appearance.refreshNativeAppearance();
    expect(appearance.nativeAppearance.current()?.sourceHost.hostID).toBe('other');
    expect(appearance.nativeAppearance.error()).toBe('');
  });
  it('restores the same Host palette before resume GET, preserving it if the Host is offline', async () => {
    const appearance = await import('./appearance'); appearance.NativeAppearanceSync(); await flush();
    const palette = appearance.nativeAppearance.current()?.cssVars;
    harness.lifecycle = 'background'; rerun(); await flush();
    harness.request.mockRejectedValueOnce(new Error('offline on resume'));
    harness.lifecycle = 'active'; rerun(); await flush();
    expect(appearance.nativeAppearance.current()?.cssVars).toBe(palette);
    expect(appearance.nativeAppearance.error()).toBe('offline on resume');
    expect(harness.native.mock.calls.filter(([name]) => name === 'appearance.apply')).toHaveLength(2);
    expect(harness.setColorScheme).toHaveBeenCalledExactlyOnceWith('dark');
  });
  it('exposes refresh failure and unsupported fonts separately while retaining the valid palette', async () => {
    harness.native.mockImplementation(async (name) => name === 'appearance.reset' ? { revision: 1 } : { uiFontFamily: 'system-ui', monoFontFamily: 'monospace', assistantFontFamilies: { light: 'JetBrains Mono', dark: 'JetBrains Mono' }, unsupportedFonts: ['Inter'] });
    const appearance = await import('./appearance'); appearance.NativeAppearanceSync(); await flush();
    const previous = appearance.nativeAppearance.current(); expect(previous?.unsupportedFonts).toEqual(['Inter']);
    harness.request.mockRejectedValueOnce(new Error('Host unavailable'));
    await appearance.refreshNativeAppearance();
    expect(appearance.nativeAppearance.current()).toBe(previous); expect(appearance.nativeAppearance.error()).toBe('Host unavailable');
    await appearance.refreshNativeAppearance(); expect(appearance.nativeAppearance.error()).toBe('');
  });
  it('saves color mode to canonical Host fields, preserves both selected themes and re-reads instead of storing local appearance', async () => {
    let settings = { themeId: 'jetbrains-dark', themeVariant: 'dark', useSystemTheme: false, lightThemeId: 'jetbrains-light', darkThemeId: 'jetbrains-dark', fontSize: 105 };
    harness.request.mockImplementation(async (_path, method, body) => {
      if (method === 'PUT') settings = { ...settings, ...body };
      return settings;
    });
    const appearance = await import('./appearance'); appearance.NativeAppearanceSync(); await flush();
    harness.request.mockClear();
    await appearance.saveNativeAppearanceMode('light', () => true, harness.request);
    expect(harness.request.mock.calls).toEqual([
      ['/api/config/settings'],
      ['/api/config/settings', 'PUT', { useSystemTheme: false, themeVariant: 'light', themeId: 'jetbrains-light', lightThemeId: 'jetbrains-light', darkThemeId: 'jetbrains-dark' }],
      ['/api/config/settings'],
    ]);
    expect(appearance.nativeAppearance.current()?.mode).toBe('light'); expect(appearance.nativeAppearance.saving()).toBe(false);
    harness.request.mockClear(); await appearance.saveNativeAppearanceMode('system', () => true, harness.request);
    expect(harness.request).toHaveBeenCalledWith('/api/config/settings', 'PUT', expect.objectContaining({ useSystemTheme: true, themeVariant: 'dark', themeId: 'jetbrains-dark' }));
    expect(appearance.nativeAppearance.current()?.mode).toBe('system');
  });
  it('failed canonical writes retain the prior mode and expose only a safe error to settings callers', async () => {
    const appearance = await import('./appearance'); appearance.NativeAppearanceSync(); await flush();
    harness.request.mockImplementation(async (_path, method) => {
      if (method === 'PUT') throw new Error('sensitive Host URL and settings sentinel');
      return { themeId: 'jetbrains-dark', themeVariant: 'dark', useSystemTheme: false };
    });
    await expect(appearance.saveNativeAppearanceMode('light', () => true, harness.request)).rejects.toThrow('chat.chatInput.toast.reloadFailed');
    expect(appearance.nativeAppearance.current()?.mode).toBe('dark');
    expect(appearance.nativeAppearance.error()).not.toContain('sentinel');
    expect(appearance.nativeAppearance.saving()).toBe(false);
  });
  it('refuses an unbound save helper without borrowing the current root sender', async () => {
    const appearance = await import('./appearance'); appearance.NativeAppearanceSync(); await flush();
    harness.request.mockClear(); harness.native.mockClear();
    await expect(appearance.saveNativeAppearanceMode('light', () => true)).rejects.toThrow('chat.chatInput.toast.reloadFailed');
    expect(harness.request).not.toHaveBeenCalled(); expect(harness.native).not.toHaveBeenCalled();
  });
  it('selecting system writes the actual device appearance rather than the old forced dark variant', async () => {
    harness.native.mockImplementation(async name => name === 'appearance.reset' ? { revision: 1 } : {
      uiFontFamily: 'system-ui', monoFontFamily: 'monospace', assistantFontFamilies: { light: 'JetBrains Mono', dark: 'JetBrains Mono' }, unsupportedFonts: [], systemColorScheme: 'light',
    });
    let settings = { themeId: 'jetbrains-dark', themeVariant: 'dark', useSystemTheme: false, lightThemeId: 'jetbrains-light', darkThemeId: 'jetbrains-dark' };
    harness.request.mockImplementation(async (_path, method, body) => { if (method === 'PUT') settings = { ...settings, ...body }; return settings; });
    const appearance = await import('./appearance'); appearance.NativeAppearanceSync(); await flush();
    await appearance.saveNativeAppearanceMode('system', () => true, harness.request);
    expect(harness.request).toHaveBeenCalledWith('/api/config/settings', 'PUT', expect.objectContaining({ useSystemTheme: true, themeVariant: 'light', themeId: 'jetbrains-light' }));
  });
  it('fences an old polling result and prevents duplicate writes while a color-mode mutation is pending', async () => {
    let settings = { themeId: 'jetbrains-dark', themeVariant: 'dark', useSystemTheme: false };
    harness.request.mockImplementation(async (_path, method, body) => { if (method === 'PUT') settings = { ...settings, ...body }; return settings; });
    const appearance = await import('./appearance'); appearance.NativeAppearanceSync(); await flush();
    const old = deferred<unknown>(); harness.request.mockReturnValueOnce(old.promise);
    const polling = appearance.refreshNativeAppearance(); await flush();
    const write = deferred<unknown>();
    harness.request.mockImplementation(async (_path, method, body) => { if (method === 'PUT') { settings = { ...settings, ...body }; return write.promise; } return settings; });
    const mutation = appearance.saveNativeAppearanceMode('light', () => true, harness.request); await flush();
    await expect(appearance.saveNativeAppearanceMode('dark', () => true, harness.request)).rejects.toThrow();
    const before = harness.request.mock.calls.length; await appearance.refreshNativeAppearance(); expect(harness.request).toHaveBeenCalledTimes(before);
    old.resolve({ themeId: 'nord-light', themeVariant: 'light' }); await polling;
    expect(appearance.nativeAppearance.current()?.mode).toBe('dark');
    write.resolve(settings); await mutation;
    expect(appearance.nativeAppearance.current()?.themeIDs.light).toBe('carbonfox-light');
    expect(appearance.nativeAppearance.current()?.mode).toBe('light');
  });
  it.each(['other Host', 'same-Host lease'] as const)('does not send a color-mode PUT after %s changes during its initial GET', async boundary => {
    const appearance = await import('./appearance'); appearance.NativeAppearanceSync(); await flush();
    const read = deferred<unknown>(); harness.request.mockReturnValueOnce(read.promise);
    const pending = appearance.saveNativeAppearanceMode('light', () => true, harness.request); await flush();
    if (boundary === 'other Host') harness.connection = { id: 'other', url: 'https://other.example' };
    harness.epoch++; rerun(); await flush();
    read.resolve({ themeId: 'jetbrains-dark', themeVariant: 'dark' }); await pending;
    expect(harness.request.mock.calls.filter(([, method]) => method === 'PUT')).toHaveLength(0);
    expect(appearance.nativeAppearance.saving()).toBe(false);
  });
  it('resolves artwork, table rules and card colors in the rendering window even against the system scheme', async () => {
    harness.platform = { os: 'macos', desktop: true };
    harness.scheme = 'dark';
    const { createDesktopAppearance } = await import('./desktop-appearance');
    const { colorScheme, token, setWindowColorReader } = await import('./appearance-colors');
    const { nativeMarkdownTableStyles } = await import('./transcript-body-markdown');
    const main = createDesktopAppearance('main'), second = createDesktopAppearance('second');
    main.mount(); second.mount(); await flush();
    await second.save({ useSystemTheme: false, themeVariant: 'light', lightThemeId: 'flexoki-light' }, () => true);
    let owner = second;
    setWindowColorReader(() => owner);
    try {
      const light = second.current()!.cssVars.light;
      expect(colorScheme()).toBe('light');
      expect(nativeMarkdownTableStyles({}, 'reply').tableRow).toMatchObject({ borderColor: light.border });
      expect(token('background')).toBe(light.background);
      expect(token('foreground')).toBe(light.foreground);
      owner = main;
      expect(colorScheme()).toBe('dark');
      expect(token('accent')).toBe(main.current()!.cssVars.dark.accent);
      harness.scheme = 'light';
      expect(token('background')).toBe(main.current()!.cssVars.light.background);
      owner = second;
      expect(token('background')).toBe(light.background);
    } finally { setWindowColorReader(); }
  });
  it('keeps appearance on the client per window and connection across refresh and reopen', async () => {
    harness.platform = { os: 'windows', desktop: true };
    const { createDesktopAppearance } = await import('./desktop-appearance');
    const { nativeAppearance, nativeChatTextStyle } = await import('./appearance');
    const a = createDesktopAppearance('main'), b = createDesktopAppearance('main-2');
    let selected = a;
    nativeAppearance.desktop = () => selected;
    a.mount(); b.mount(); await flush();
    expect(a.current()?.fontSize).toBe(100);
    expect(a.mode()).toBe('system');
    const prior = b.current();
    const saving = a.save({ lightThemeId: 'flexoki-light', fontSize: 150, editorFontSize: 17, codeFontSize: 115, padding: 130 }, () => true);
    selected = b;
    await saving;
    await a.saveMode('light', () => true);
    const size = nativeChatTextStyle('markdown').fontSize;
    expect(nativeAppearance.current()).toBe(prior);
    selected = a;
    expect(nativeChatTextStyle('markdown').fontSize).toBeGreaterThan(size);
    expect(a.current()?.webTheme?.light.metadata.id).toBe('flexoki-light');
    harness.request.mockResolvedValue({ fontSize: 70, themeVariant: 'dark', showReasoningTraces: true });
    await a.refresh();
    expect(a.showReasoningTraces()).toBe(true);
    expect(a.current()).toMatchObject({ mode: 'light', fontSize: 150, codeFontSize: 115, padding: 130 });
    const restored = createDesktopAppearance('main');
    restored.mount(); await flush();
    expect(restored.preferences().editorFontSize).toBe(17);
    expect(restored.mode()).toBe('light');
    harness.connection = { id: 'other', url: 'https://other.example' };
    rerun(); await flush();
    expect(restored.mode()).toBe('system');
    expect(restored.current()?.fontSize).toBe(100);
    expect(harness.request.mock.calls.every(args => args.length === 1)).toBe(true);
    expect(harness.setTheme).not.toHaveBeenCalled();
    expect(harness.setColorScheme).not.toHaveBeenCalled();
  });
  it('switches desktop modes after selecting only the active palette in General settings', async () => {
    harness.platform = { os: 'macos', desktop: true };
    const { createDesktopAppearance } = await import('./desktop-appearance');
    const window = createDesktopAppearance('main');
    window.mount(); await window.ready();
    const dark = window.current()!.themeIDs.dark;
    await window.save({ themeVariant: 'light', lightThemeId: 'jetbrains-light', themeId: 'jetbrains-light' }, () => true);
    harness.scheme = 'dark';
    await window.saveMode('system', () => true);
    expect(window.current()?.webTheme?.dark.metadata.id).toBe(dark);
    const restored = createDesktopAppearance('main');
    restored.mount(); await restored.ready();
    expect(restored.mode()).toBe('system');
    expect(restored.current()?.themeIDs).toEqual({ light: 'jetbrains-light', dark });
  });
  it('uses the captured Relay window even when another Host becomes focused before storage settles', async () => {
    const { createDesktopAppearance } = await import('./desktop-appearance');
    const remote = (id: string) => {
      const request = vi.fn(async () => ({ fontSize: 180, themeVariant: 'dark', showReasoningTraces: id === 'a' }));
      return { connection: () => ({ id, url: 'https://relay.example', transportID: `route-${id}` }),
        epoch: () => 1, runtimeScope: () => ({ hostID: id, lease: `lease-${id}` }), captureHostRequest: () => request, request };
    };
    const one = remote('a'), two = remote('b');
    const a = createDesktopAppearance('main'), b = createDesktopAppearance('main-2');
    harness.activeHostRuntime = one; a.mount();
    harness.activeHostRuntime = two; b.mount();
    await flush();
    await a.save({ language: 'zh-CN', monoFont: 'system-mono', terminalFontSize: 18 }, () => true);
    await a.saveMode('light', () => true);
    await Promise.all([a.refresh(), b.refresh()]);
    expect(a.currentTransportID()).toBe('route-a');
    expect(a.language()).toBe('zh-CN');
    expect(b.language()).toBeUndefined();
    expect(a.current()).toMatchObject({ mode: 'light', terminalFontSize: 18 });
    expect(b.current()).toMatchObject({ mode: 'system', terminalFontSize: 13 });
    expect(a.showReasoningTraces()).toBe(true);
    expect(b.showReasoningTraces()).toBe(false);
    for (const rt of [one, two]) expect(rt.request.mock.calls).toEqual([['/api/config/settings'], ['/api/config/settings']]);
    expect(harness.disk.size).toBe(1);
    expect(harness.request).not.toHaveBeenCalled();
  });
  it('serializes local cycles, rolls back disk failure and rejects a retired write', async () => {
    const { createDesktopAppearance } = await import('./desktop-appearance');
    const a = createDesktopAppearance('main');
    a.mount(); await flush();
    await Promise.all([a.saveMode('light', () => true), a.saveMode('dark', () => true)]);
    expect(a.mode()).toBe('dark');
    harness.write.mockRejectedValueOnce(new Error('disk'));
    await expect(a.saveMode('light', () => true)).rejects.toThrow('disk');
    expect(a.mode()).toBe('dark');
    const stale = a.save({ fontSize: 155 }, () => true);
    harness.epoch++; rerun();
    await expect(stale).rejects.toThrow('Retired');
    await flush();
    expect(a.current()?.fontSize).toBe(100);
    expect(harness.write).toHaveBeenCalledTimes(3);
  });
  it('coalesces reconnects and keeps the same projection on unchanged refreshes', async () => {
    const { createDesktopAppearance } = await import('./desktop-appearance');
    const a = createDesktopAppearance('main'); a.mount(); await flush();
    const prior = a.current(); harness.request.mockClear();
    for (let i = 0; i < 50; i++) emit('reconnected');
    await flush();
    expect(harness.request).toHaveBeenCalledTimes(1);
    expect(a.current()).toBe(prior);
  });
  it('never paints dark-mode gray text on light colorScheme while a fixed-dark snapshot is still loaded', async () => {
    harness.scheme = 'dark';
    harness.request.mockResolvedValue({ themeId: 'cursor-dark', themeVariant: 'dark', useSystemTheme: false, lightThemeId: 'carbonfox-light', darkThemeId: 'cursor-dark' });
    const appearance = await import('./appearance'); appearance.NativeAppearanceSync(); await flush();
    expect(appearance.nativeAppearance.current()?.mode).toBe('dark');
    expect(appearance.nativeChatTextStyle('assistant').color?.toLowerCase()).toBe('#dedede');

    // Immediately after Cmd+/ flips colorScheme to 'light' (before Host refresh settles):
    harness.scheme = 'light';
    expect(appearance.nativeChatTextStyle('assistant').color?.toLowerCase()).toBe('#212121');
    expect(appearance.nativeChatTextStyle('user').color?.toLowerCase()).toBe('#212121');
    expect(appearance.nativeChatSurfaceStyle('assistant').backgroundColor?.toLowerCase()).toBe('#ffffff');
  });

});
