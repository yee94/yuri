import { describe, expect, it, vi } from 'vitest';

const nshStub = vi.hoisted(() => {
  const makeSignal = <T>(initial: T) => {
    let value = initial;
    const fn = (() => value) as (() => T) & {
      set: (next: T) => void;
      update: (updater: (prev: T) => T) => void;
    };
    fn.set = (next: T) => {
      value = next;
    };
    fn.update = (updater: (prev: T) => T) => {
      value = updater(value);
    };
    return fn;
  };
  return {
    signal: makeSignal,
    computed: <T>(fn: () => T) => fn,
    effect: () => {},
    cleanup: () => {},
    untracked: <T>(fn: () => T) => fn(),
    batch: (fn: () => void) => fn(),
    colorScheme: () => 'dark' as const,
    locale: () => 'zh-CN',
    setColorScheme: () => {},
    token: () => '#1a1a1a',
    windowSize: () => ({ width: 1280, height: 800 }),
    platform: { os: 'macos', desktop: true },
    host: { params: { desktop: true }, on: () => () => {} },
    Storage: {
      getItem: async () => null,
      setItem: async () => {},
    },
    Clipboard: {
      writeText: async () => 'written',
    },
    openUrl: async () => ({ opened: true }),
    Text: () => null,
    View: () => null,
    Scroll: () => null,
    WebView: () => null,
    Image: () => null,
    lifecycle: () => 'active' as const,
    reduceMotion: () => false,
    createAnimatedValue: (initial: number) => ({
      set: () => {},
      keyframes: async () => {},
      stop: async () => {},
      value: initial,
    }),
  };
});

vi.mock('nsh', () => nshStub);
vi.mock('nsh/base', () => ({
  Button: () => null,
}));
vi.mock('nsh/desktop', () => ({
  isAvailable: false,
  currentWindow: () => ({ set: () => {} }),
  Menu: { setApplicationMenu: () => {}, popup: async () => {} },
}));
vi.mock('./gui-plugin-factory', () => ({
  captureGuiPluginFactory: () => {
    throw new Error('not_used_in_unit_test');
  },
}));
vi.mock('./gui-plugin-composition', () => ({
  createGuiPluginComposition: () => {
    throw new Error('not_used_in_unit_test');
  },
}));
vi.mock('./gui-plugin-browser/device', () => ({
  createGuiPluginDevice: () => ({
    close: () => {},
  }),
}));
vi.mock('./appearance', () => ({
  nativeAppearance: {
    current: () => null,
  },
}));
vi.mock('./state', () => ({
  app: {
    connection: nshStub.signal(null),
    runtimeScope: nshStub.signal(null),
    projects: nshStub.signal([]),
    sessions: nshStub.signal([]),
  },
  captureHostRequest: () => async () => [],
  epoch: nshStub.signal(1),
}));
vi.mock('./desktop-motion', () => ({
  DESKTOP_BTN_TRANSITION: {},
  DESKTOP_SOLID_ACTIVE_STYLE: {},
  DesktopSpinner: () => null,
  desktopConfigureDisclosureLayout: () => {},
  desktopConfigurePanelLayout: () => {},
}));
vi.mock('./desktop-titlebar', () => ({
  desktopLeftControlsClearance: () => 78,
  DesktopWindowsWindowControls: () => null,
}));

import { nativeGuiPluginPort, nshWebViewStoragePrompt } from './gui-plugin-entry';
import {
  createDesktopGuiPluginBridgeHandler,
  resolveDesktopPluginIcon,
} from './desktop-state';

function createFakeWindow(props: Record<string, unknown> = {}) {
  const listeners = new Map<string, Set<{ fn: (event: unknown) => void; once: boolean }>>();
  const win: Record<string, unknown> = {
    ...props,
    addEventListener(type: string, fn: (event: unknown) => void, opts?: { once?: boolean }) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add({ fn, once: Boolean(opts?.once) });
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      const set = listeners.get(type);
      if (!set) return;
      for (const entry of set) {
        if (entry.fn === fn) set.delete(entry);
      }
    },
    dispatch(type: string, event: unknown) {
      const set = listeners.get(type);
      if (!set) return;
      for (const entry of [...set]) {
        if (entry.once) set.delete(entry);
        entry.fn(event);
      }
    },
  };
  return win as unknown as Window & { dispatch(type: string, event: unknown): void };
}

describe('Desktop GUI plugin port and bridge', () => {
  it('prefers webkit.messageHandlers.guiPluginPreview over window.nsh when present', async () => {
    const webkitPost = vi.fn(async (msg: unknown) => ({ via: 'webkit', msg }));
    const nshPost = vi.fn();
    const win = createFakeWindow({
      webkit: { messageHandlers: { guiPluginPreview: { postMessage: webkitPost } } },
      nsh: { postMessage: nshPost },
    });

    const port = nativeGuiPluginPort(win);
    const result = await port.postMessage({ name: 'bootstrap' });

    expect(result).toEqual({ via: 'webkit', msg: { name: 'bootstrap' } });
    expect(webkitPost).toHaveBeenCalledTimes(1);
    expect(nshPost).not.toHaveBeenCalled();
  });

  it('falls back to window.nsh.postMessage with callId correlation (resolve + reject + pagehide)', async () => {
    const sent: string[] = [];
    const win = createFakeWindow({
      nsh: {
        postMessage(raw: string) {
          sent.push(raw);
        },
      },
    });

    const port = nativeGuiPluginPort(win);
    const p1 = port.postMessage({ name: 'bootstrap' });
    const p2 = port.postMessage({ name: 'state', phase: 'mounted' });

    expect(sent).toHaveLength(2);
    const m1 = JSON.parse(sent[0]!);
    const m2 = JSON.parse(sent[1]!);
    expect(m1).toEqual({ __yuriGuiPort: 1, callId: 1, payload: { name: 'bootstrap' } });
    expect(m2).toEqual({
      __yuriGuiPort: 1,
      callId: 2,
      payload: { name: 'state', phase: 'mounted' },
    });

    // Reply out of order: reject callId 2 first, resolve callId 1 second
    win.dispatch('message', {
      data: JSON.stringify({ __yuriGuiPort: 1, callId: 2, ok: false, error: 'boom_error' }),
    });
    win.dispatch('message', {
      data: JSON.stringify({ __yuriGuiPort: 1, callId: 1, ok: true, value: { ready: true } }),
    });

    await expect(p2).rejects.toThrow('boom_error');
    await expect(p1).resolves.toEqual({ ready: true });

    // Pending call rejects cleanly on pagehide
    const p3 = port.postMessage({ name: 'intent' });
    win.dispatch('pagehide', {});
    await expect(p3).rejects.toThrow('GUI_NATIVE_PORT_CLOSED');
  });

  it('throws GUI_NATIVE_PORT_UNAVAILABLE when neither webkit nor nsh bridge exists', () => {
    const win = createFakeWindow();
    expect(() => nativeGuiPluginPort(win)).toThrow('GUI_NATIVE_PORT_UNAVAILABLE');
  });

  it('nshWebViewStoragePrompt keeps window.prompt on webkit and uses sync XHR on desktop', () => {
    const promptSpy = vi.fn(() => '{"ok":true,"value":"abc"}');
    const iosWin = createFakeWindow({
      webkit: { messageHandlers: { guiPluginPreview: { postMessage: vi.fn() } } },
      prompt: promptSpy,
    });
    const iosStorage = nshWebViewStoragePrompt(iosWin);
    expect(iosStorage('yuri.gui.storage.v1', '{"op":"get"}')).toBe('{"ok":true,"value":"abc"}');
    expect(promptSpy).toHaveBeenCalledWith('yuri.gui.storage.v1', '{"op":"get"}');

    const calls: { method: string; url: string; async: boolean; headers: Record<string, string>; body: string }[] = [];
    let nextStatus = 200;
    let nextBody = '{"ok":true,"value":"stored"}';
    class FakeXHR {
      status = 0;
      responseText = '';
      private entry = { method: '', url: '', async: true, headers: {} as Record<string, string>, body: '' };
      open(method: string, url: string, asyncFlag: boolean) {
        this.entry.method = method;
        this.entry.url = url;
        this.entry.async = asyncFlag;
      }
      setRequestHeader(key: string, val: string) {
        this.entry.headers[key] = val;
      }
      send(body: string) {
        this.entry.body = body;
        calls.push(this.entry);
        this.status = nextStatus;
        this.responseText = nextBody;
      }
    }

    const desktopWin = createFakeWindow({ XMLHttpRequest: FakeXHR });
    const desktopStorage = nshWebViewStoragePrompt(desktopWin);
    expect(desktopStorage('yuri.gui.storage.v1', '{"operation":{"method":"keys"}}')).toBe(
      '{"ok":true,"value":"stored"}',
    );
    expect(calls[0]).toEqual({
      method: 'POST',
      url: '/__gui/storage',
      async: false,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'yuri.gui.storage.v1',
        request: '{"operation":{"method":"keys"}}',
      }),
    });

    nextStatus = 500;
    expect(desktopStorage('yuri.gui.storage.v1', '{}')).toBeNull();
  });

  it('handles bootstrap, request, cancel, catalog, state, and device messages end-to-end with nativeGuiPluginPort', async () => {
    const scope = { hostID: 'host-desktop', lease: 'lease-1' };
    const states: string[] = [];
    const catalogs: unknown[] = [];
    const requests: unknown[] = [];

    const handler = createDesktopGuiPluginBridgeHandler({
      scope,
      owner: 'desktop_gui_1',
      intent: { kind: 'catalog', directory: '/workspace' },
      getThemeContext: () => ({
        locale: 'zh-CN',
        mode: 'dark',
        themeCSS: ':root { --background: #1A1A1A; }',
      }),
      getLabels: () => ({
        loading: 'Loading',
        failed: 'Failed',
        retry: 'Retry',
        source: 'Source',
        preview: 'Preview',
      }),
      sendRequest: async wire => {
        requests.push(wire);
        return {
          status: 200,
          mime: 'application/json',
          headers: { 'x-yuri-file-exists': 'true' },
          base64: Buffer.from('[]').toString('base64'),
        };
      },
      onState: phase => states.push(phase),
      onCatalog: cat => catalogs.push(cat),
      onDevice: async (method, input) => ({ handled: method, input }),
    });

    // Wire nativeGuiPluginPort directly to createDesktopGuiPluginBridgeHandler!
    const win = createFakeWindow({
      nsh: {
        postMessage(raw: string) {
          void handler.handleEnvelope(raw).then(reply => {
            if (reply) win.dispatch('message', { data: reply });
          });
        },
      },
    });
    const port = nativeGuiPluginPort(win);

    // 1. bootstrap
    const bootstrap = (await port.postMessage({ name: 'bootstrap' })) as Record<string, unknown>;
    expect(bootstrap.runtimeKey).toBe('nsh:host-desktop');
    expect(bootstrap.locale).toBe('zh-CN');
    expect(bootstrap.mode).toBe('dark');
    expect(bootstrap.network).toEqual({ ready: true });
    expect(bootstrap.intent).toEqual({
      expectedHost: scope,
      owner: 'desktop_gui_1',
      kind: 'catalog',
      inventoryOnly: false,
      directory: '/workspace',
    });

    // 2. request
    const reqRes = await port.postMessage({
      name: 'request',
      expectedHost: scope,
      id: '1',
      input: { method: 'GET', route: '/api/plugin', headers: {} },
    });
    expect(reqRes).toEqual({
      status: 200,
      mime: 'application/json',
      headers: { 'x-yuri-file-exists': 'true' },
      base64: Buffer.from('[]').toString('base64'),
    });
    expect(requests).toHaveLength(1);

    // 3. cancel
    expect(await port.postMessage({ name: 'cancel', expectedHost: scope, id: '2' })).toBe(true);
    await expect(
      port.postMessage({
        name: 'request',
        expectedHost: scope,
        id: '2',
        input: { method: 'GET', route: '/api/plugin', headers: {} },
      }),
    ).rejects.toThrow('GUI_PLUGIN_ABORTED');

    // 4. catalog
    const pageKey = JSON.stringify(['agent-tracker', 'board']);
    expect(
      await port.postMessage({
        name: 'catalog',
        expectedHost: scope,
        apps: [{ key: pageKey, pluginId: 'agent-tracker', title: '需求跟进', icon: 'window-analytics' }],
        enabledPluginCount: 1,
      }),
    ).toBe(true);
    expect(catalogs).toEqual([
      {
        apps: [{ key: pageKey, pluginId: 'agent-tracker', title: '需求跟进', icon: 'window-analytics' }],
        enabledPluginCount: 1,
      },
    ]);

    // 5. state
    expect(await port.postMessage({ name: 'state', expectedHost: scope, phase: 'mounted' })).toBe(true);
    expect(await port.postMessage({ name: 'state', expectedHost: scope, phase: 'unmatched' })).toBe(true);
    expect(states).toEqual(['mounted', 'unmatched']);

    // Stale scope rejected
    await expect(
      port.postMessage({
        name: 'state',
        expectedHost: { hostID: 'other', lease: 'stale' },
        phase: 'mounted',
      }),
    ).rejects.toThrow('runtime_host_scope_stale');

    // 6. device
    expect(
      await port.postMessage({
        name: 'device',
        expectedHost: scope,
        method: 'copy',
        input: { text: 'hello' },
      }),
    ).toEqual({ ok: true, value: { handled: 'copy', input: { text: 'hello' } } });

    handler.dispose();
  });

  it('maps plugin icon aliases and falls back safely', () => {
    expect(resolveDesktopPluginIcon('window-analytics')).toBe('bar-chart-box');
    expect(resolveDesktopPluginIcon('globe')).toBe('global');
    expect(resolveDesktopPluginIcon('non-existent-icon')).toBe('apps-2-ai');
    expect(resolveDesktopPluginIcon(undefined)).toBe('apps-2-ai');
  });
});
