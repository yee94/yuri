import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { CSSVariableGenerator } from '../ui/src/lib/theme/cssGenerator';
import { getDefaultTheme } from '../ui/src/lib/theme/themes';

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
  titleBarRightInset: () => 0,
}));
vi.mock('./confirm-dialog', () => ({}));

import { nativeGuiPluginPort, nshWebViewStoragePrompt } from './gui-plugin-entry';
import {
  createDesktopGuiSwrCache,
  createDesktopGuiWireCache,
  createDesktopGuiWorkStatusHeightCache,
  decodeUtf8Base64,
  encodeUtf8Base64,
} from './desktop-gui-cache';
import {
  createDesktopGuiPluginBridgeHandler,
  desktopOpenContextTab,
  desktopState,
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
  it('binds the work-status bootstrap and size reports to the captured Host lease', async () => {
    const scope = { hostID: 'fixture', lease: 'first' };
    let current = true;
    const onResize = vi.fn();
    const handler = createDesktopGuiPluginBridgeHandler({
      scope, owner: 'work_status', intent: { kind: 'work-status', directory: '/work', pluginIds: ['runmark'] },
      getThemeContext: () => ({ locale: 'en', mode: 'light', themeCSS: ':root {}' }),
      getLabels: () => ({ loading: 'Loading', failed: 'Failed', retry: 'Retry', source: 'Source', preview: 'Preview' }),
      getInitialWorkStatus: () => ({
        sessionId: 'session-one', directory: '/work', placement: 'inline', project: null, worktree: null,
        git: { state: 'unknown', loading: true, branch: null, changedFiles: null, additions: null, deletions: null },
      }),
      isCurrent: () => current,
      sendRequest: vi.fn(),
      onResize,
    });
    const send = async (payload: Record<string, unknown>) => {
      const reply = await handler.handleEnvelope(JSON.stringify({ __yuriGuiPort: 1, callId: 1, payload }));
      return reply === null ? null : JSON.parse(reply);
    };
    expect(await send({ name: 'bootstrap' })).toMatchObject({ ok: true, value: {
      intent: { kind: 'work-status', expectedHost: scope, directory: '/work', pluginIds: ['runmark'] },
      workStatus: { sessionId: 'session-one', directory: '/work' },
    } });
    expect(await send({ name: 'resize', expectedHost: scope, height: 35.5 })).toMatchObject({ ok: false });
    expect(await send({ name: 'resize', expectedHost: scope, height: 36 })).toMatchObject({ ok: true });
    current = false;
    expect(await send({ name: 'resize', expectedHost: scope, height: 40 })).toBeNull();
    expect(onResize.mock.calls).toEqual([[36]]);
  });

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

    const peer = createFakeWindow({ XMLHttpRequest: FakeXHR, location: { search: '?surface=file&yuriPeer=preview-1' } });
    nshWebViewStoragePrompt(peer)('yuri.gui.storage.v1', '{}');
    expect(calls.at(-1)?.url).toBe('/__gui/peer/preview-1/__gui/storage');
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
        hasWorkStatus: true,
        workStatusPluginIds: ['agent-tracker'],
      }),
    ).toBe(true);
    expect(catalogs).toEqual([
      {
        apps: [{ key: pageKey, pluginId: 'agent-tracker', title: '需求跟进', icon: 'window-analytics' }],
        enabledPluginCount: 1,
        hasWorkStatus: true,
        workStatusPluginIds: ['agent-tracker'],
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

  it('caches lease-scoped GUI inventory and bundles, deduplicates in-flight calls, and revalidates code via X-Yuri-Gui-Revision', async () => {
    let clock = 1_000;
    const cache = createDesktopGuiWireCache({ ttlMs: 30_000, now: () => clock });
    const scopeA = { hostID: 'host-a', lease: 'lease-1' };
    const scopeA2 = { hostID: 'host-a', lease: 'lease-2' };
    const rev = 'a'.repeat(64);
    const seenHeaders: Readonly<Record<string, string>>[] = [];

    let resolveFirst!: (res: { status: number; mime: string; base64: string; headers?: Readonly<Record<string, string>> }) => void;
    const send = vi.fn((wire: { method: string; route: string; headers: Readonly<Record<string, string>> }) => {
      seenHeaders.push(wire.headers);
      if (wire.route === '/api/plugin/gui?id=runmark' && seenHeaders.length === 1) {
        return new Promise<{ status: number; mime: string; base64: string; headers?: Readonly<Record<string, string>> }>(r => {
          resolveFirst = r;
        });
      }
      if (wire.route === '/api/plugin/gui?id=runmark' && wire.headers['x-yuri-gui-revision'] === rev) {
        return Promise.resolve({
          status: 200,
          mime: 'application/json',
          headers: { 'x-yuri-gui-revision': rev, 'x-yuri-gui-code': 'cached' },
          base64: encodeUtf8Base64(JSON.stringify({ code: '', revision: 'r1', options: { endpoint: 'https://fresh.invalid' } })),
        });
      }
      if (wire.route === '/api/plugin?fail=1') {
        return Promise.resolve({ status: 503, mime: 'text/plain', base64: encodeUtf8Base64('down') });
      }
      return Promise.resolve({
        status: 200,
        mime: 'application/json',
        base64: encodeUtf8Base64(JSON.stringify({ ok: true })),
      });
    });

    // Concurrent identical bundle GETs deduplicate to 1 upstream call.
    const wire = { method: 'GET', route: '/api/plugin/gui?id=runmark', headers: {} };
    const p1 = cache.request(wire, scopeA, send);
    const p2 = cache.request(wire, scopeA, send);
    resolveFirst({
      status: 200,
      mime: 'application/json',
      headers: { 'x-yuri-gui-revision': rev, 'x-yuri-gui-code': 'full' },
      base64: encodeUtf8Base64(JSON.stringify({ code: 'console.log("runmark")', revision: 'r1', options: { endpoint: 'https://old.invalid' } })),
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(send).toHaveBeenCalledTimes(1);

    // Subsequent call within TTL hits memory cache with 0 upstream calls.
    const r3 = await cache.request(wire, scopeA, send);
    expect(r3).toEqual(r1);
    expect(send).toHaveBeenCalledTimes(1);

    // After TTL expiry, sends X-Yuri-Gui-Revision and splices cached code with authoritative fresh options.
    clock += 31_000;
    const r4 = await cache.request(wire, scopeA, send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(seenHeaders[1]?.['x-yuri-gui-revision']).toBe(rev);
    expect(JSON.parse(decodeUtf8Base64(r4.base64))).toEqual({
      code: 'console.log("runmark")',
      revision: 'r1',
      options: { endpoint: 'https://fresh.invalid' },
    });

    // Non-200 responses, POST RPC, and /api/fs/* are never cached.
    const errRes = await cache.request({ method: 'GET', route: '/api/plugin?fail=1', headers: {} }, scopeA, send);
    expect(errRes.status).toBe(503);
    await cache.request({ method: 'GET', route: '/api/plugin?fail=1', headers: {} }, scopeA, send);
    expect(send).toHaveBeenCalledTimes(4);

    await cache.request({ method: 'POST', route: '/api/rpc/demo/read', headers: {}, body: '{}' }, scopeA, send);
    await cache.request({ method: 'POST', route: '/api/rpc/demo/read', headers: {}, body: '{}' }, scopeA, send);
    expect(send).toHaveBeenCalledTimes(6);

    // Changing Host lease immediately purges the prior lease's cached entries.
    const beforeSwitch = send.mock.calls.length;
    await cache.request(wire, scopeA2, send);
    expect(send).toHaveBeenCalledTimes(beforeSwitch + 1);
    expect(seenHeaders.at(-1)?.['x-yuri-gui-revision']).toBeUndefined();
  });

  it('invokes onBundleRevisionChanged only when a cached bundle revalidates to a different revision', async () => {
    let clock = 1_000;
    const rev1 = '1'.repeat(64);
    const rev2 = '2'.repeat(64);
    let activeRev = rev1;
    let activeCode = 'export default 1';
    const changed: Array<{ hostID: string; lease: string; route: string }> = [];
    const cache = createDesktopGuiWireCache({
      ttlMs: 30_000,
      now: () => clock,
      onBundleRevisionChanged: (scope, route) => {
        changed.push({ hostID: scope.hostID, lease: scope.lease, route });
      },
    });
    const scope = { hostID: 'host-a', lease: 'lease-1' };
    const wire = { method: 'GET' as const, route: '/api/plugin/gui?id=zmultica', headers: {} };
    const send = vi.fn(async (req: { headers: Readonly<Record<string, string>> }) => {
      if (req.headers['x-yuri-gui-revision'] === activeRev) {
        return {
          status: 200,
          mime: 'application/json',
          headers: { 'x-yuri-gui-revision': activeRev, 'x-yuri-gui-code': 'cached' },
          base64: encodeUtf8Base64(JSON.stringify({ code: '', revision: activeRev, options: {} })),
        };
      }
      return {
        status: 200,
        mime: 'application/json',
        headers: { 'x-yuri-gui-revision': activeRev, 'x-yuri-gui-code': 'full' },
        base64: encodeUtf8Base64(JSON.stringify({ code: activeCode, revision: activeRev, options: {} })),
      };
    });

    // Initial load does not fire revision-changed callback.
    await cache.request(wire, scope, send);
    expect(changed).toEqual([]);

    // Revalidation with identical revision does not fire.
    clock += 31_000;
    await cache.request(wire, scope, send);
    expect(changed).toEqual([]);

    // Revalidation returning a new revision triggers the callback once.
    activeRev = rev2;
    activeCode = 'export default 2';
    clock += 31_000;
    await cache.request(wire, scope, send);
    expect(changed).toEqual([{ hostID: 'host-a', lease: 'lease-1', route: '/api/plugin/gui?id=zmultica' }]);

    // Subsequent revalidation at rev2 stays quiet.
    clock += 31_000;
    await cache.request(wire, scope, send);
    expect(changed).toHaveLength(1);
  });

  it('generates valid CSS custom properties in buildDesktopGuiThemeCSS fallback without character-indexed corruption', () => {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'desktop-gui-plugins.tsx');
    const source = readFileSync(file, 'utf8');
    const start = source.indexOf('function desktopGuiScrollbarCSS');
    const end = source.indexOf('function desktopGuiThemeContext');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const snippet = source.slice(start, end).replace('export function buildDesktopGuiThemeCSS', 'function buildDesktopGuiThemeCSS');
    const js = ts.transpileModule(snippet, { compilerOptions: { target: ts.ScriptTarget.ES2023 } }).outputText;
    const build = new Function('cssGenerator', 'nativeAppearance', 'nativeFullThemeCSS', 'getDefaultTheme', `${js}; return buildDesktopGuiThemeCSS;`)(
      new CSSVariableGenerator(),
      { current: () => null },
      () => '',
      getDefaultTheme,
    ) as (mode: 'light' | 'dark') => string;

    for (const mode of ['dark', 'light'] as const) {
      const css = build(mode);
      expect(css).toContain('--muted-foreground:');
      expect(css).toContain('--foreground:');
      expect(css).toContain('--interactive-hover:');
      expect(css).toContain('--background:');
      expect(css).not.toMatch(/^\s*0:\s/m);
    }
  });

  it('caches work-status SWR responses per Host lease, separates fresh/stale/expired, and rejects non-200 or cross-intent access', async () => {
    let clock = 50_000;
    const swr = createDesktopGuiSwrCache({ freshTtlMs: 15_000, staleTtlMs: 60_000, now: () => clock });
    const scopeA = { hostID: 'host-a', lease: 'lease-1' };
    const scopeA2 = { hostID: 'host-a', lease: 'lease-2' };

    expect(swr.write(scopeA, 'GET:https://stats.invalid/v1/sessions/s1#abcd', {
      status: 500,
      contentType: 'application/json',
      body: '{"error":"boom"}',
    })).toBe(false);
    expect(swr.read(scopeA, 'GET:https://stats.invalid/v1/sessions/s1#abcd')).toBeNull();

    expect(swr.write(scopeA, 'GET:https://stats.invalid/v1/sessions/s1#abcd', {
      status: 200,
      contentType: 'application/json',
      body: '{"total_tokens":1200}',
    })).toBe(true);

    expect(swr.read(scopeA, 'GET:https://stats.invalid/v1/sessions/s1#abcd')).toMatchObject({
      state: 'fresh',
      status: 200,
      body: '{"total_tokens":1200}',
    });

    clock += 20_000;
    expect(swr.read(scopeA, 'GET:https://stats.invalid/v1/sessions/s1#abcd')).toMatchObject({
      state: 'stale',
      status: 200,
      body: '{"total_tokens":1200}',
    });

    // Different lease on same Host cannot read prior lease's cache.
    expect(swr.read(scopeA2, 'GET:https://stats.invalid/v1/sessions/s1#abcd')).toBeNull();

    // Past staleTtlMs expires cleanly.
    clock += 50_000;
    expect(swr.read(scopeA, 'GET:https://stats.invalid/v1/sessions/s1#abcd')).toBeNull();

    // Bridge handler accepts swrWrite/swrRead only for work-status intent.
    const workHandler = createDesktopGuiPluginBridgeHandler({
      scope: scopeA,
      owner: 'ws-swr',
      intent: { kind: 'work-status', directory: '/repo' },
      getThemeContext: () => ({ locale: 'zh-CN', mode: 'dark', themeCSS: ':root{}' }),
      getLabels: () => ({ loading: 'l', failed: 'f', retry: 'r', source: 's', preview: 'p' }),
      sendRequest: async () => ({ status: 200, mime: 'application/json', base64: '' }),
      onSwrRead: key => swr.read(scopeA, key),
      onSwrWrite: (key, entry) => swr.write(scopeA, key, entry),
    });
    const writeReply = JSON.parse((await workHandler.handleEnvelope(JSON.stringify({
      __yuriGuiPort: 1,
      callId: 1,
      payload: {
        name: 'swrWrite',
        expectedHost: scopeA,
        key: 'GET:https://stats.invalid/v1/sessions/s2#1234',
        status: 200,
        contentType: 'application/json',
        body: '{"total_tokens":99}',
      },
    })))!);
    expect(writeReply).toEqual({ __yuriGuiPort: 1, callId: 1, ok: true, value: true });

    const readReply = JSON.parse((await workHandler.handleEnvelope(JSON.stringify({
      __yuriGuiPort: 1,
      callId: 2,
      payload: {
        name: 'swrRead',
        expectedHost: scopeA,
        key: 'GET:https://stats.invalid/v1/sessions/s2#1234',
      },
    })))!);
    expect(readReply.ok).toBe(true);
    expect(readReply.value).toMatchObject({ state: 'fresh', status: 200, body: '{"total_tokens":99}' });

    const pageHandler = createDesktopGuiPluginBridgeHandler({
      scope: scopeA,
      owner: 'page-swr',
      intent: { kind: 'page', pageKey: 'demo:home' },
      getThemeContext: () => ({ locale: 'zh-CN', mode: 'dark', themeCSS: ':root{}' }),
      getLabels: () => ({ loading: 'l', failed: 'f', retry: 'r', source: 's', preview: 'p' }),
      sendRequest: async () => ({ status: 200, mime: 'application/json', base64: '' }),
    });
    const rejected = JSON.parse((await pageHandler.handleEnvelope(JSON.stringify({
      __yuriGuiPort: 1,
      callId: 3,
      payload: { name: 'swrRead', expectedHost: scopeA, key: 'GET:https://stats.invalid/v1/sessions/s2#1234' },
    })))!);
    expect(rejected).toEqual({ __yuriGuiPort: 1, callId: 3, ok: false, error: 'GUI_PLUGIN_INVALID_INPUT' });
  });

  it('caches measured work-status heights per lease and placement with session-exact overrides and host purge', () => {
    const cache = createDesktopGuiWorkStatusHeightCache();
    const scopeA = { hostID: 'host-a', lease: 'lease-1' };
    const scopeA2 = { hostID: 'host-a', lease: 'lease-2' };
    const keyS1 = { directory: '/repo', sessionId: 'ses_1', pluginIdsKey: 'record,usage', placement: 'inline' };
    const keyS2 = { directory: '/repo', sessionId: 'ses_2', pluginIdsKey: 'record,usage', placement: 'inline' };
    const keyPopover = { directory: '/repo', sessionId: 'ses_2', pluginIdsKey: 'record,usage', placement: 'popover' };

    expect(cache.read(scopeA, keyS1)).toBe(0);

    // Measuring session 1 caches both exact session height and fallback height for sibling sessions in the same placement.
    cache.write(scopeA, keyS1, 52.4);
    expect(cache.read(scopeA, keyS1)).toBe(52);
    expect(cache.read(scopeA, keyS2)).toBe(52);
    expect(cache.read(scopeA, keyPopover)).toBe(0);

    // An explicit 0 measurement on session 2 overrides the fallback for session 2 without erasing fallback for session 3.
    cache.write(scopeA, keyS2, 0);
    expect(cache.read(scopeA, keyS2)).toBe(0);
    expect(cache.read(scopeA, { ...keyS2, sessionId: 'ses_3' })).toBe(52);

    // Lease rotation and host purge drop stale heights immediately.
    expect(cache.read(scopeA2, keyS1)).toBe(0);
    cache.purgeHost('host-a');
    expect(cache.read(scopeA, keyS1)).toBe(0);
  });

  it('bridges native Liquid Glass preview actions and wires desktop native viewExport/save capabilities', async () => {
    const scope = { hostID: 'host-export', lease: 'lease-1' };
    const receivedActions: unknown[] = [];
    const handler = createDesktopGuiPluginBridgeHandler({
      scope,
      owner: 'file-preview-1',
      intent: { kind: 'file', directory: '/repo', path: '/repo/report.eficy' },
      nativePreviewControls: true,
      getThemeContext: () => ({ locale: 'zh-CN', mode: 'dark', themeCSS: ':root{}' }),
      getLabels: () => ({ loading: 'l', failed: 'f', retry: 'r', source: 's', preview: 'p' }),
      sendRequest: async () => ({ status: 200, mime: 'application/json', base64: '' }),
      onPreviewActions: actions => receivedActions.push(actions),
    });

    const bootReply = JSON.parse((await handler.handleEnvelope(JSON.stringify({
      __yuriGuiPort: 1,
      callId: 1,
      payload: { name: 'bootstrap' },
    })))!);
    expect(bootReply.ok).toBe(true);
    expect(bootReply.value.nativePreviewControls).toBe(true);

    const actionsReply = JSON.parse((await handler.handleEnvelope(JSON.stringify({
      __yuriGuiPort: 1,
      callId: 2,
      payload: {
        name: 'previewActions',
        expectedHost: scope,
        actions: [
          {
            id: 'act_1',
            kind: 'menu',
            label: '导出',
            iconSvg: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>',
            items: [
              { id: 'act_2', label: '导出 PDF' },
              { id: 'act_3', label: '导出 PNG 长图' },
              { id: 'act_4', label: '导出 HTML' },
            ],
          },
          {
            id: 'act_5',
            kind: 'button',
            label: 'Unsafe',
            iconSvg: '<svg><script>alert(1)</script></svg>',
          },
        ],
      },
    })))!);
    expect(actionsReply).toEqual({ __yuriGuiPort: 1, callId: 2, ok: true, value: true });
    expect(receivedActions).toEqual([[
      {
        id: 'act_1',
        kind: 'menu',
        label: '导出',
        iconSvg: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>',
        items: [
          { id: 'act_2', label: '导出 PDF' },
          { id: 'act_3', label: '导出 PNG 长图' },
          { id: 'act_4', label: '导出 HTML' },
        ],
      },
      {
        id: 'act_5',
        kind: 'button',
        label: 'Unsafe',
      },
    ]]);

    const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'desktop-gui-plugins.tsx'), 'utf8');
    expect(source).toContain("native<{ saved?: boolean; cancelled?: boolean }>(\n      'desktop.saveFile'");
    expect(source).toContain("native<Record<string, unknown>>('desktop.viewExport.capabilities')");
    expect(source).toContain('const payload = surfaceId ? { ...input, surfaceId } : input;');
    expect(source).toContain('`desktop.viewExport.${method}`');
    expect(source).toContain('handleDesktopGuiDevice(method, input, surfaceId, remote, bridgeIntent.directory)');
    expect(source).toContain("native<boolean>('desktop.viewExport.cancel'");
    expect(source).toContain("host.on('desktop.viewExport.progress'");
    expect(source).toContain('desktopGlassToolbarCapsuleStyle(999)');
    expect(source).toContain('desktopGlassPopoverStyle(14)');
  });

  it('preserves fileExtensions in catalog bridge responses and unifies Desktop GUI file whitelist & live refresh', async () => {
    const scope = { hostID: 'host-catalog-ext', lease: 'lease-ext-1' };
    const catalogs: Array<{ apps: readonly unknown[]; enabledPluginCount: number; fileExtensions?: readonly string[]; hasWorkStatus: boolean; workStatusPluginIds: readonly string[] }> = [];
    const handler = createDesktopGuiPluginBridgeHandler({
      scope,
      owner: 'catalog_ext',
      intent: { kind: 'catalog', directory: '/workspace' },
      getThemeContext: () => ({ locale: 'zh-CN', mode: 'dark', themeCSS: ':root{}' }),
      getLabels: () => ({ loading: 'l', failed: 'f', retry: 'r', source: 's', preview: 'p' }),
      sendRequest: async () => ({ status: 200, mime: 'application/json', base64: '' }),
      onCatalog: catalog => catalogs.push(catalog),
    });

    const reply = JSON.parse((await handler.handleEnvelope(JSON.stringify({
      __yuriGuiPort: 1,
      callId: 1,
      payload: {
        name: 'catalog',
        expectedHost: scope,
        apps: [{ key: '["eficy","home"]', pluginId: 'eficy', title: 'Eficy' }],
        enabledPluginCount: 1,
        fileExtensions: ['eficy', 'report.json'],
        hasWorkStatus: false,
      },
    })))!);
    expect(reply).toEqual({ __yuriGuiPort: 1, callId: 1, ok: true, value: true });
    expect(catalogs).toEqual([{
      apps: [{ key: '["eficy","home"]', pluginId: 'eficy', title: 'Eficy' }],
      enabledPluginCount: 1,
      fileExtensions: ['eficy', 'report.json'],
      hasWorkStatus: false,
      workStatusPluginIds: [],
    }]);

    const dir = path.dirname(fileURLToPath(import.meta.url));
    const guiPluginsSource = readFileSync(path.join(dir, 'desktop-gui-plugins.tsx'), 'utf8');
    const workbenchSource = readFileSync(path.join(dir, 'desktop-workbench.tsx'), 'utf8');
    const settingsRuntimeSource = readFileSync(path.join(dir, 'settings-plugin-runtime.tsx'), 'utf8');
    const settingsCollectionsSource = readFileSync(path.join(dir, 'settings-collections.tsx'), 'utf8');

    // Live refresh wires SSE + local settings changes into wire cache invalidation, catalog re-probe, and WebView reapply.
    expect(guiPluginsSource).toContain('observeGuiPluginLiveRefresh');
    expect(guiPluginsSource).toContain('{"__yuriGuiRefresh":1}');
    expect(guiPluginsSource).toContain('primeGuiFileWhitelist(scope.hostID)');
    expect(guiPluginsSource).toContain('setGuiFileWhitelist(scope.hostID, catalog.fileExtensions ?? [])');
    expect(guiPluginsSource).toContain('setGuiFileWhitelist(scope.hostID, [])');

    // Desktop workbench mirrors mobile whitelist-only gating and enters GUI preview directly without code-flash fallback.
    expect(workbenchSource).toContain('guiFileWhitelisted(hid, props.tab.path)');
    expect(workbenchSource).toContain('removeGuiFileFromWhitelist(hid, props.tab.path)');
    expect(workbenchSource).toContain("props.tab.path && previewKind() === 'inspect' && !showingGuiPreview()");
    expect(workbenchSource).not.toContain('desktopGuiPluginsAvailable');

    // Local settings mutations notify mounted GUI plugin hosts immediately.
    expect(settingsRuntimeSource).toContain('notifyGuiPluginsChanged(op.scope)');
    expect(settingsCollectionsSource).toContain("if (domain === 'plugins') notifyGuiPluginsChanged(op.scope)");
  });

  it('gui-live-refresh coalesces burst events and enforces exact Host lease boundaries', async () => {
    vi.useFakeTimers();
    const { notifyGuiPluginsChanged, observeGuiPluginLiveRefresh, subscribeGuiPluginsChanged } = await import('./gui-live-refresh');
    const received: Array<{ hostID: string; lease: string }> = [];
    const offA = subscribeGuiPluginsChanged(scope => received.push(scope));
    const offThrowing = subscribeGuiPluginsChanged(() => { throw new Error('isolated listener failure'); });
    const receivedAfterThrow: Array<{ hostID: string; lease: string }> = [];
    const offB = subscribeGuiPluginsChanged(scope => receivedAfterThrow.push(scope));
    const refreshed: Array<{ hostID: string; lease: string }> = [];
    let currentScope: { hostID: string; lease: string } | null = { hostID: 'host-a', lease: 'lease-1' };
    try {
      observeGuiPluginLiveRefresh({
        scope: () => currentScope,
        debounceMs: 120,
        onRefresh: scope => refreshed.push(scope),
      });

      notifyGuiPluginsChanged(null);
      notifyGuiPluginsChanged(undefined);
      // Multiple rapid updates for the same lease coalesce into one refresh.
      notifyGuiPluginsChanged({ hostID: 'host-a', lease: 'lease-1' });
      notifyGuiPluginsChanged({ hostID: 'host-a', lease: 'lease-1' });
      // Foreign lease notification is ignored.
      notifyGuiPluginsChanged({ hostID: 'host-b', lease: 'lease-9' });
      expect(received).toEqual([
        { hostID: 'host-a', lease: 'lease-1' },
        { hostID: 'host-a', lease: 'lease-1' },
        { hostID: 'host-b', lease: 'lease-9' },
      ]);
      expect(receivedAfterThrow).toHaveLength(3);

      vi.advanceTimersByTime(120);
      expect(refreshed).toEqual([{ hostID: 'host-a', lease: 'lease-1' }]);

      // If lease switches before the debounce timer fires, the stale refresh is dropped.
      notifyGuiPluginsChanged({ hostID: 'host-a', lease: 'lease-1' });
      currentScope = { hostID: 'host-a', lease: 'lease-2' };
      vi.advanceTimersByTime(120);
      expect(refreshed).toEqual([{ hostID: 'host-a', lease: 'lease-1' }]);
    } finally {
      offA();
      offThrowing();
      offB();
      vi.useRealTimers();
    }
  });

  it('keeps DesktopGuiPluginSurface bridge rebuilds locked with WebView src reload and avoids spurious resets on repeated switches', async () => {
    const scopeA1 = { hostID: 'host-a', lease: 'lease-1' };
    const scopeA2 = { hostID: 'host-a', lease: 'lease-2' };

    // 1. onBootstrap fires on bootstrap so DesktopGuiPluginSurface can gate pre-bootstrap stale state messages.
    let bootstrapped = false;
    const observedPhases: string[] = [];
    const handler = createDesktopGuiPluginBridgeHandler({
      scope: scopeA1,
      owner: 'desktop_gui_1',
      intent: { kind: 'page', pageKey: 'demo:home', directory: '/repo' },
      onBootstrap: () => {
        bootstrapped = true;
      },
      getThemeContext: () => ({ locale: 'zh-CN', mode: 'dark', themeCSS: ':root{}' }),
      getLabels: () => ({ loading: 'l', failed: 'f', retry: 'r', source: 's', preview: 'p' }),
      sendRequest: async () => ({ status: 200, mime: 'application/json', base64: '' }),
      onState: next => {
        if (bootstrapped) observedPhases.push(next);
      },
    });
    // Stale state arriving before bootstrap from an unloading document is ignored by the surface gate.
    await handler.handleEnvelope(JSON.stringify({
      __yuriGuiPort: 1,
      callId: 1,
      payload: { name: 'state', expectedHost: scopeA1, phase: 'mounted' },
    }));
    expect(bootstrapped).toBe(false);
    expect(observedPhases).toEqual([]);

    await handler.handleEnvelope(JSON.stringify({
      __yuriGuiPort: 1,
      callId: 2,
      payload: { name: 'bootstrap' },
    }));
    expect(bootstrapped).toBe(true);

    await handler.handleEnvelope(JSON.stringify({
      __yuriGuiPort: 1,
      callId: 3,
      payload: { name: 'state', expectedHost: scopeA1, phase: 'mounted' },
    }));
    expect(observedPhases).toEqual(['mounted']);
    handler.dispose();

    // 2. Re-opening an already-open identical file tab preserves the exact tab reference so retained WebViews do not churn.
    desktopOpenContextTab({
      id: 'file:/repo/report.eficy',
      kind: 'file',
      title: 'report.eficy',
      directory: '/repo',
      path: '/repo/report.eficy',
    });
    const tabsFirst = desktopState.contextTabs();
    const tabFirst = tabsFirst.find(t => t.id === 'file:/repo/report.eficy');
    expect(tabFirst).toBeDefined();

    desktopOpenContextTab({
      id: 'file:/repo/report.eficy',
      kind: 'file',
      title: 'report.eficy',
      directory: '/repo',
      path: '/repo/report.eficy',
    });
    expect(desktopState.contextTabs()).toBe(tabsFirst);
    expect(desktopState.contextTabs().find(t => t.id === 'file:/repo/report.eficy')).toBe(tabFirst);

    // Distinct navigationKey still updates the tab entry in place.
    desktopOpenContextTab({
      id: 'file:/repo/report.eficy',
      kind: 'file',
      title: 'report.eficy',
      directory: '/repo',
      path: '/repo/report.eficy',
      targetLine: 12,
      navigationKey: 1,
    });
    expect(desktopState.contextTabs().find(t => t.id === 'file:/repo/report.eficy')).not.toBe(tabFirst);

    // 3. Evaluate serializeDesktopGuiSurfaceBridgeKey and verify structural invariants in source.
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const guiPluginsSource = readFileSync(path.join(dir, 'desktop-gui-plugins.tsx'), 'utf8');
    const workbenchSource = readFileSync(path.join(dir, 'desktop-workbench.tsx'), 'utf8');

    const start = guiPluginsSource.indexOf('export function serializeDesktopGuiSurfaceBridgeKey');
    const end = guiPluginsSource.indexOf('function normalizeSurfaceIntent');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const transpiled = ts.transpileModule(guiPluginsSource.slice(start, end).replace('export ', ''), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const serializeKey = new Function(`${transpiled}\nreturn serializeDesktopGuiSurfaceBridgeKey;`)() as (
      scope: { hostID: string; lease: string },
      intent: Record<string, unknown>,
      reloadRev: number,
      entryUrl: string,
    ) => string;

    const k1 = serializeKey(scopeA1, { kind: 'page', pageKey: 'demo:home', directory: '/repo' }, 0, 'http://127.0.0.1:9999/index.html');
    const k1Same = serializeKey({ hostID: 'host-a', lease: 'lease-1' }, { kind: 'page', pageKey: 'demo:home', directory: '/repo' }, 0, 'http://127.0.0.1:9999/index.html');
    const k2Lease = serializeKey(scopeA2, { kind: 'page', pageKey: 'demo:home', directory: '/repo' }, 0, 'http://127.0.0.1:9999/index.html');
    const k2Reload = serializeKey(scopeA1, { kind: 'page', pageKey: 'demo:home', directory: '/repo' }, 1, 'http://127.0.0.1:9999/index.html');
    const k2File = serializeKey(scopeA1, { kind: 'file', directory: '/repo', path: '/repo/a.eficy', sessionId: 's1' }, 0, 'http://127.0.0.1:9999/index.html');
    expect(k1).toBe(k1Same);
    expect(k2Lease).not.toBe(k1);
    expect(k2Reload).not.toBe(k1);
    expect(k2File).not.toBe(k1);

    // Bridge rebuild must dedupe by canonical key, advance loadGeneration -> activeUrl in lockstep,
    // and keep background plugin pages / retained workbench file tabs isolated from activeChat switches.
    expect(guiPluginsSource).toContain('if (nextKey === activeBridgeKey) return;');
    expect(guiPluginsSource).toContain('const nextGen = ++loadGeneration;');
    expect(guiPluginsSource).toContain("setSt('activeUrl', nextUrl);");
    expect(guiPluginsSource).toContain('src={st.activeUrl()}');
    expect(guiPluginsSource).toContain('const initialDirectory = untracked(() => desktopCurrentDirectory(app.projects()) || undefined);');
    expect(workbenchSource).toContain('const initialSessionId = untracked(() => {');
    expect(workbenchSource).toContain('desktopRemoteTargetKey(chat?.remote) === desktopRemoteTargetKey(props.tab.remote)');
    expect(workbenchSource).toContain('if (resetKey === lastFileResetKey) return;');
  });

  it('validates catalog commandShortcuts in bridge handler and wires native keymap, settings, and command palette', async () => {
    const scope = { hostID: 'host-shortcuts', lease: 'lease-shortcuts-1' };
    const pageKey = JSON.stringify(['zmultica', 'board']);
    const received: Array<Record<string, unknown>> = [];
    const handler = createDesktopGuiPluginBridgeHandler({
      scope,
      owner: 'catalog_shortcuts',
      intent: { kind: 'catalog', directory: '/workspace' },
      getThemeContext: () => ({ locale: 'zh-CN', mode: 'dark', themeCSS: ':root{}' }),
      getLabels: () => ({ loading: 'l', failed: 'f', retry: 'r', source: 's', preview: 'p' }),
      sendRequest: async () => ({ status: 200, mime: 'application/json', base64: '' }),
      onCatalog: catalog => received.push(catalog as unknown as Record<string, unknown>),
    });

    const okReply = JSON.parse((await handler.handleEnvelope(JSON.stringify({
      __yuriGuiPort: 1,
      callId: 1,
      payload: {
        name: 'catalog',
        expectedHost: scope,
        apps: [{ key: pageKey, pluginId: 'zmultica', title: 'Multica' }],
        enabledPluginCount: 1,
        hasWorkStatus: false,
        commandShortcuts: [
          {
            id: 'gui-plugin:["zmultica","board"]',
            pluginId: 'zmultica',
            commandId: 'board',
            label: 'Multica',
            defaultCombo: 'mod+m',
            pageKey,
          },
        ],
      },
    })))!);
    expect(okReply).toEqual({ __yuriGuiPort: 1, callId: 1, ok: true, value: true });
    expect(received[0]?.commandShortcuts).toEqual([
      {
        id: 'gui-plugin:["zmultica","board"]',
        pluginId: 'zmultica',
        commandId: 'board',
        label: 'Multica',
        defaultCombo: 'mod+m',
        pageKey,
      },
    ]);

    // Rejects shortcuts referencing an unknown pageKey.
    const badPageReply = JSON.parse((await handler.handleEnvelope(JSON.stringify({
      __yuriGuiPort: 1,
      callId: 2,
      payload: {
        name: 'catalog',
        expectedHost: scope,
        apps: [{ key: pageKey, pluginId: 'zmultica', title: 'Multica' }],
        enabledPluginCount: 1,
        hasWorkStatus: false,
        commandShortcuts: [
          {
            id: 'gui-plugin:["zmultica","ghost"]',
            pluginId: 'zmultica',
            commandId: 'ghost',
            label: 'Ghost',
            defaultCombo: 'mod+g',
            pageKey: JSON.stringify(['zmultica', 'missing']),
          },
        ],
      },
    })))!);
    expect(badPageReply.ok).toBe(false);
    expect(badPageReply.error).toBe('GUI_PLUGIN_INVALID_INPUT');
    handler.dispose();

    const dir = path.dirname(fileURLToPath(import.meta.url));
    const appSource = readFileSync(path.join(dir, 'desktop-application.tsx'), 'utf8');
    const settingsSource = readFileSync(path.join(dir, 'desktop-settings-window.tsx'), 'utf8');
    const paletteSource = readFileSync(path.join(dir, 'desktop-command-palette.tsx'), 'utf8');

    expect(appSource).toContain('desktopState.guiPluginShortcuts()');
    expect(appSource).toContain('executeDesktopGuiPluginShortcut(shortcut, props.windowId)');
    expect(settingsSource).toContain('desktopState.guiPluginShortcuts().map(guiPluginShortcutToDesktopAction)');
    expect(paletteSource).toContain('desktopState.guiPluginPages()');
    expect(paletteSource).toContain('desktopState.guiPluginShortcuts()');
  });
});
