import { describe, expect, it, vi } from 'vitest';
import { bindGuiAppsOwner, bindGuiPluginPreview, presentGuiPluginPreview, readGuiAppCatalog, readGuiPluginCommandShortcuts, readGuiPluginDocumentIntent, readGuiPluginInventory, validateGuiPluginPreviewIntent } from './gui-plugin-preview';

describe('framework-neutral GUI preview contract', () => {
  const scope = { hostID: 'synthetic-host', lease: 'synthetic-scope' };
  it('keeps inventory failures distinct from empty success, rejecting missing/duplicate owner IDs', () => {
    expect(readGuiPluginInventory([])).toEqual([]);
    expect(readGuiPluginInventory([{ id: 'server-only', features: {}, state: { status: 'active' } }])).toEqual([
      { id: 'server-only', features: { gui: false }, state: { status: 'active' } },
    ]);
    for (const value of [undefined, {}, [{ features: { gui: true }, state: { status: 'active' } }],
      [{ id: '', features: { gui: true }, state: { status: 'active' } }],
      [{ id: 'one', features: {}, state: { status: 'unknown' } }],
      [{ id: 'one', features: {}, state: { status: 'active' } }, { id: 'one', features: {}, state: { status: 'active' } }],
    ]) expect(() => readGuiPluginInventory(value)).toThrow('GUI_PLUGIN_INVALID_INVENTORY');
  });
  it('does not infer a suffix parser, first session, endpoint, or browser URL', async () => {
    const calls: unknown[] = [];
    for (const path of ['/work/报告 #.eficy', 'reports/data.report.json', 'C:\\work\\data.report']) {
      const intent = { sessionId: 'actual-session', directory: '/work', path };
      expect(validateGuiPluginPreviewIntent(intent)).toEqual(intent);
      await presentGuiPluginPreview(async (name, input) => { calls.push([name, input]); expect(input.expectedHost).toEqual(scope); expect(input.owner).toBe('owner-A'); expect(Object.isFrozen(input.expectedHost)).toBe(true); return { closed: true }; }, intent, scope, () => true, 'owner-A');
    }
    expect(calls).toHaveLength(3);
    expect(calls.every(call => Array.isArray(call) && call[0] === 'plugins.preview.present')).toBe(true);
    for (const path of ['https://outside.invalid/a.eficy', 'javascript:alert(1)', 'data:text/plain,x', '/work/a\0.eficy']) {
      expect(() => validateGuiPluginPreviewIntent({ sessionId: 's', directory: '/work', path })).toThrow('GUI_PLUGIN_INVALID_INPUT');
    }
    await expect(presentGuiPluginPreview(async () => ({ success: true }), { sessionId: 's', directory: '/work', path: 'a.report' }, scope, () => true, 'owner-A')).rejects.toThrow('GUI_PLUGIN_INVALID_OUTPUT');
    let current = true;
    await expect(presentGuiPluginPreview(async () => { current = false; return { closed: true }; }, { sessionId: 's', directory: '/work', path: 'a.report' }, scope, () => current, 'owner-A')).rejects.toThrow('runtime_host_scope_stale');
  });
  it('binds every open and late cleanup to its exact owner, even before present settles', async () => {
    const calls: { name: string; owner: unknown }[] = [];
    const replies = new Map<unknown, (result: unknown) => void>();
    let sequence = 0;
    const bound = bindGuiPluginPreview(scope, async (name, input) => {
      calls.push({ name, owner: input.owner }); expect(input.expectedHost).toEqual(scope);
      if (name === 'plugins.preview.close') return true;
      return new Promise(resolve => { replies.set(input.owner, resolve); });
    }, () => `owner-${++sequence}`, () => true);
    const intent = { sessionId: 's', directory: '/work', path: 'a.report' };
    const a = bound.present(intent);
    await bound.close();
    const b = bound.present(intent);
    replies.get('owner-1')?.({ closed: true }); await a;
    expect(calls.filter(call => call.name === 'plugins.preview.close')).toEqual([{ name: 'plugins.preview.close', owner: 'owner-1' }]);
    replies.get('owner-2')?.({ closed: true }); await b;
    expect(calls.at(-1)).toEqual({ name: 'plugins.preview.close', owner: 'owner-2' });
  });
});

describe('native Apps owner and wire', () => {
  const expectedHost = { hostID: 'host', lease: 'lease' };
  const context = { runtimeKey: 'nsh:host', preferenceKey: 'yuri.inst.aG9zdA.gui-plugins.disabled', locale: 'en', mode: 'light' as const, themeCSS: ':root{}',
    labels: { loading: 'Loading', failed: 'Error', back: 'Back', close: 'Close', retry: 'Retry', source: 'Source', preview: 'Preview' } };
  const app = { key: '["plugin","a"]', pluginId: 'plugin', title: 'A' };
  const bind = (call: Parameters<typeof bindGuiAppsOwner>[0]['call']) => {
    let sequence = 0;
    return bindGuiAppsOwner({ expectedHost, context, identify: () => `owner-${++sequence}`, isCurrent: () => true, call });
  };
  it('validates exact catalog rows, unique keys, optional fileExtensions and per-mode intents', () => {
    expect(readGuiAppCatalog({ apps: [app], enabledPluginCount: 1 }).apps).toEqual([app]);
    expect(readGuiAppCatalog({ apps: [app], enabledPluginCount: 1, fileExtensions: ['eficy', 'report.json'] }).fileExtensions).toEqual(['eficy', 'report.json']);
    for (const value of [{ apps: [app, app], enabledPluginCount: 1 }, { apps: [{ ...app, pluginId: 'other' }], enabledPluginCount: 1 },
      { apps: [{ ...app, render: 'hidden' }], enabledPluginCount: 1 }, { apps: [app], enabledPluginCount: 0 }, { apps: [], enabledPluginCount: 0, extra: true },
      { apps: [], enabledPluginCount: 0, fileExtensions: ['eficy'] }, { apps: [], enabledPluginCount: 1, fileExtensions: ['eficy', 'eficy'] },
      { apps: [], enabledPluginCount: 1, fileExtensions: ['.eficy'] }, { apps: [], enabledPluginCount: 1, fileExtensions: ['../eficy'] },
      { apps: [], enabledPluginCount: 1, fileExtensions: 'eficy' }]) {
      expect(() => readGuiAppCatalog(value)).toThrow('GUI_PLUGIN_INVALID_OUTPUT');
    }
    for (const value of [{ kind: 'catalog' }, { kind: 'catalog', inventoryOnly: true, path: '/work/x' }, { kind: 'page', key: 'not a host key' },
      { kind: 'page', key: app.key, sessionId: 's' }, { kind: 'file', directory: '/work', path: '/work/x', key: app.key }]) {
      expect(() => readGuiPluginDocumentIntent(value)).toThrow('GUI_PLUGIN_INVALID_INPUT');
    }
    const validShortcut = {
      id: 'gui-plugin:["plugin","board"]',
      pluginId: 'plugin',
      commandId: 'board',
      label: 'Board',
      defaultCombo: 'mod+m',
      pageKey: app.key,
      declarative: true,
    };
    expect(readGuiPluginCommandShortcuts([validShortcut], new Set([app.key]))).toEqual([validShortcut]);
    for (const bad of [
      'not-an-array',
      [validShortcut, validShortcut],
      [{ ...validShortcut, pageKey: '["other","a"]' }],
      [{ ...validShortcut, pageKey: '["plugin","missing"]' }],
      [{ ...validShortcut, extra: true }],
      [{ ...validShortcut, defaultCombo: 'mod+\n' }],
    ]) {
      expect(() => readGuiPluginCommandShortcuts(bad, new Set([app.key]))).toThrow('GUI_PLUGIN_INVALID_INPUT');
    }
  });
  it('uses the narrow capability and rejects inventory failure without fabricating empty apps', async () => {
    const call = vi.fn(async (name: string, input: Record<string, unknown>) => {
      if (name === 'plugins.preview.close') return true;
      if (input.owner === 'owner-2') throw Error('inventory unavailable');
      return { apps: [], enabledPluginCount: 0 };
    });
    const owner = bind(call), signal = new AbortController().signal;
    expect(await owner.listEnabledPlugins(signal)).toBe(0);
    await expect(owner.list(signal)).rejects.toThrow('inventory unavailable');
    expect(await owner.list(signal)).toEqual({ apps: [], enabledPluginCount: 0 });
    expect(call.mock.calls).toEqual([true, false, false].flatMap((inventoryOnly, index) => {
      const owner = `owner-${index + 1}`;
      return [['plugins.preview.present', { kind: 'catalog', inventoryOnly, expectedHost, owner, context }], ['plugins.preview.close', { expectedHost, owner }]];
    }));
  });
  it('serializes A → B → C across an explicit close and ignores A’s late native result', async () => {
    let finishA!: (value: unknown) => void, closeA!: (value: unknown) => void;
    const aReply = new Promise(resolve => { finishA = resolve; });
    const aClose = new Promise(resolve => { closeA = resolve; });
    const call = vi.fn(async (name: string, input: Record<string, unknown>) => {
      if (input.owner === 'owner-1') return name === 'plugins.preview.present' ? aReply : aClose;
      return name === 'plugins.preview.present' ? { closed: true } : true;
    });
    const owner = bind(call);
    const a = owner.open(app.key);
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
    const b = owner.open('["plugin","b"]');
    const retirement = owner.close();
    const c = owner.open('["plugin","c"]');
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
    expect(call.mock.calls.map(([name, args]) => [name, args.owner])).toEqual([['plugins.preview.present', 'owner-1'], ['plugins.preview.close', 'owner-1']]);
    closeA(true);
    await Promise.all([a, b, c, retirement]);
    finishA({ ignored: true });
    expect(call.mock.calls.slice(2).map(([name, args]) => [name, args.owner])).toEqual([['plugins.preview.present', 'owner-3'], ['plugins.preview.close', 'owner-3']]);
  });
  it('abort retires only the catalog ticket and a rejected close remains retryable', async () => {
    let failClose = true;
    const call = vi.fn(async (name: string, input: Record<string, unknown>) => {
      if (name === 'plugins.preview.present' && input.owner === 'owner-1') return new Promise(() => {});
      if (name === 'plugins.preview.close' && failClose) return false;
      return name === 'plugins.preview.present' ? { closed: true } : true;
    });
    const owner = bind(call), controller = new AbortController();
    const result = expect(owner.list(controller.signal)).rejects.toThrow('GUI_PLUGIN_INVALID_OUTPUT');
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce());
    controller.abort();
    await result;
    await expect(owner.open(app.key)).rejects.toThrow('GUI_PLUGIN_INVALID_OUTPUT');
    expect(call.mock.calls.filter(([name]) => name === 'plugins.preview.present')).toHaveLength(1);
    failClose = false;
    await owner.open(app.key);
    expect(call.mock.calls.at(-1)?.[1].owner).toBe('owner-3');
  });
});
