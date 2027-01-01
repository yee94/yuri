import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { dict as en } from '../ui/src/lib/i18n/messages/en';
import { dict as es } from '../ui/src/lib/i18n/messages/es';
import { dict as fr } from '../ui/src/lib/i18n/messages/fr';
import { dict as ja } from '../ui/src/lib/i18n/messages/ja';
import { dict as ko } from '../ui/src/lib/i18n/messages/ko';
import { dict as pl } from '../ui/src/lib/i18n/messages/pl';
import { dict as ptBR } from '../ui/src/lib/i18n/messages/pt-BR';
import { dict as uk } from '../ui/src/lib/i18n/messages/uk';
import { dict as zhCN } from '../ui/src/lib/i18n/messages/zh-CN';
import { dict as zhTW } from '../ui/src/lib/i18n/messages/zh-TW';
import * as model from './model';
import { createCollectionPluginUpdates } from './settings-collection-plugins-core';
import * as settingsEntries from './settings-entries';
import * as settingsOpencodeCore from './settings-opencode-core';
import { updateNativePlugin } from './settings-plugin-runtime-core';
import * as settingsProtocol from './settings-protocol';
import * as settingsSearchCore from './settings-search-core';

const root = path.dirname(fileURLToPath(import.meta.url));
const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

type TreeNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function createReactiveRuntime() {
  const cleanups: Array<() => void> = [];
  const signal = <T>(initial: T) => {
    let value = initial;
    return Object.assign(() => value, {
      set(next: T) {
        value = next;
      },
    });
  };
  const createStore = <T extends Record<string, unknown>>(initial: T) => {
    const signals = Object.fromEntries(Object.entries(initial).map(([k, v]) => [k, signal(v)]));
    const set = (keyOrPatch: string | Partial<T>, value?: unknown) => {
      if (typeof keyOrPatch === 'string') signals[keyOrPatch]?.set(value);
      else for (const [k, v] of Object.entries(keyOrPatch)) signals[k]?.set(v);
    };
    return [signals, set] as const;
  };
  const lazyKeys = ['when', 'of', 'label', 'description', 'value', 'disabled', 'accessibilityLabel', 'target', 'diagnostics'];
  const lazyTransformer: ts.TransformerFactory<ts.SourceFile> = context => file => {
    const visit: ts.Visitor = node => {
      if (
        ts.isJsxAttribute(node) &&
        lazyKeys.includes(node.name.getText()) &&
        node.initializer &&
        ts.isJsxExpression(node.initializer) &&
        node.initializer.expression
      ) {
        return ts.factory.updateJsxAttribute(
          node,
          node.name,
          ts.factory.createJsxExpression(
            undefined,
            ts.factory.createArrowFunction(
              undefined,
              undefined,
              [],
              undefined,
              ts.factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
              node.initializer.expression,
            ),
          ),
        );
      }
      return ts.visitEachChild(node, visit, context);
    };
    return ts.visitNode(file, visit) as ts.SourceFile;
  };
  const jsx = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): TreeNode => {
    const observed = { ...(props ?? {}) };
    for (const key of lazyKeys) {
      if (typeof observed[key] === 'function') {
        Object.defineProperty(observed, key, { get: observed[key] as () => unknown, enumerable: true, configurable: true });
      }
    }
    return { type, props: observed, children };
  };
  const evalModule = <T>(filename: string, modules: Record<string, unknown>): T => {
    const code = ts.transpileModule(readFileSync(path.join(root, filename), 'utf8'), {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2023,
        jsx: ts.JsxEmit.React,
        jsxFactory: 'jsx',
        jsxFragmentFactory: 'Fragment',
      },
      transformers: { before: [lazyTransformer] },
    }).outputText;
    const exports: Record<string, unknown> = {};
    vm.runInNewContext(code, {
      exports,
      jsx,
      If: 'If',
      Each: 'Each',
      Fragment: 'Fragment',
      require: (id: string) => {
        if (!(id in modules)) throw new Error(`Unexpected module dependency in ${filename}: ${id}`);
        return modules[id];
      },
    });
    return exports as T;
  };
  const collectNodes = (value: unknown): TreeNode[] => {
    if (Array.isArray(value)) return value.flatMap(collectNodes);
    if (!value || typeof value !== 'object' || !('type' in value)) return [];
    const node = value as TreeNode;
    if (node.type === 'If') {
      const branch = node.props.when ? node.children : node.props.else;
      return collectNodes(typeof branch === 'function' ? branch() : branch);
    }
    if (node.type === 'Each') {
      const list = Array.isArray(node.props.of) ? node.props.of : [];
      const render = node.children[0] as ((item: () => unknown, index: () => number) => unknown) | undefined;
      return typeof render === 'function'
        ? list.flatMap((item, index) => collectNodes(render(() => item, () => index)))
        : [];
    }
    return [
      node,
      ...collectNodes(node.props.actions),
      ...collectNodes(node.props.headerRight),
      ...collectNodes(node.children),
    ];
  };
  return { signal, createStore, evalModule, collectNodes, cleanups };
}

describe('Yuri global config settings surface, navigation, i18n, and plugin isolation', () => {
  it('provides translated Yuri global config title and description in all ten dictionaries without opencode.json paths', () => {
    const titleKey = 'settings.nsh.page.globalConfig.title' as keyof typeof en;
    const descKey = 'settings.nsh.page.globalConfig.description' as keyof typeof en;
    expect(en[titleKey]).toContain('Yuri');
    expect(en[descKey]).toContain('yuri.jsonc');
    expect(en[descKey]).not.toMatch(/opencode\.json|\.config\/opencode/i);
    expect(zhCN[titleKey]).toBe('Yuri 全局配置');
    expect(zhCN[descKey]).toContain('yuri.jsonc');
    for (const dict of [zhCN, zhTW, ja, ko, fr, es, pl, ptBR, uk]) {
      expect(dict[titleKey]).toBeTruthy();
      expect(dict[titleKey]).toContain('Yuri');
      expect(dict[titleKey]).not.toBe(en[titleKey]);
      expect(dict[descKey]).toBeTruthy();
      expect(dict[descKey]).toContain('yuri.jsonc');
      expect(dict[descKey]).not.toBe(en[descKey]);
      expect(dict[descKey]).not.toMatch(/opencode\.json|\.config\/opencode/i);
    }
  });

  it('loads and saves /api/config/global/yuri as yuri.jsonc while keeping MCP controls intact', async () => {
    const rt = createReactiveRuntime();
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    let stored = '{\n  // Yuri global config\n  "model": "anthropic/claude-sonnet-4-5"\n}\n';
    let mcpStatus = 'connected';
    const request = vi.fn(async (reqPath: string, method = 'GET', body?: unknown) => {
      calls.push({ path: reqPath, method, body });
      if (reqPath === '/api/config/global/yuri') {
        if (method === 'PUT') {
          stored = (body as { content: string }).content;
          return { target: 'yuri', fileName: 'yuri.jsonc', content: stored };
        }
        return { target: 'yuri', fileName: 'yuri.jsonc', content: stored };
      }
      if (reqPath.startsWith('/api/config/mcp')) {
        return [{ name: 'context7', type: 'remote', enabled: true }];
      }
      if (reqPath.startsWith('/api/mcp')) {
        return { data: [{ name: 'context7', status: { status: mcpStatus } }] };
      }
      if (reqPath.startsWith('/api/experimental/mcp/context7/disconnect') && method === 'POST') {
        mcpStatus = 'disconnected';
        return { ok: true };
      }
      throw new Error(`Unexpected request: ${method} ${reqPath}`);
    });
    const op = {
      current: () => true,
      request,
      transaction: request,
      scope: { hostID: 'local', lease: 'lease-1' },
    };
    const busy = rt.signal(false);
    const ready = rt.signal(false);
    const error = rt.signal('');
    const notice = rt.signal('');
    const pageState = {
      busy,
      ready,
      error,
      notice,
      current: () => true,
      operation: () => op,
      observeOperation: () => {},
      perform: async (work: (lane: typeof op) => Promise<void>, passed = op) => {
        busy.set(true);
        try {
          await work(passed);
        } finally {
          busy.set(false);
        }
      },
    };
    const onOpen = vi.fn();
    const unbind = vi.fn();
    const bind = vi.fn((_key: string, _fn: () => void, _opts: unknown) => unbind);
    const { SettingsOpenCode } = rt.evalModule<typeof import('./settings-opencode')>('settings-opencode.tsx', {
      nsh: {
        keymap: { bind }, cleanup: (fn: () => void) => rt.cleanups.push(fn),
        computed: (fn: () => unknown) => fn,
        effect: (fn: () => void) => fn(),
        lifecycle: () => 'active',
        platform: { desktop: true, os: 'macos' },
        Scroll: 'Scroll',
        Text: 'Text',
        untracked: <T>(fn: () => T) => fn(),
        View: 'View',
      },
      'nsh/base': { Button: 'Button' },
      './Icon': { Icon: 'Icon' },
      './i18n': { t: (key: keyof typeof zhCN, args: Record<string, string> = {}) => (zhCN[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(args[k])) },
      './navigation-inset': { androidNavigationHeaderTopInset: () => 0 },
      './native-editor-style': { nativeEditorTextStyle: () => ({ fontFamily: 'monospace', fontSize: 13, lineHeight: 19 }) },
      './settings-controls': {
        createStore: rt.createStore,
        SettingsActionButton: 'SettingsActionButton',
        SettingsCodeEditor: 'SettingsCodeEditor',
        SettingsConfirmButton: 'SettingsConfirmButton',
        SettingsFeedback: 'SettingsFeedback',
        SettingsGroup: 'SettingsGroup',
        SettingsHeaderIconButton: 'SettingsHeaderIconButton',
        SettingsPageActions: 'SettingsPageActions',
        SettingsRow: 'SettingsRow',
        SettingsSheetLoading: 'SettingsSheetLoading',
        SettingsValue: 'SettingsValue',
        settingsPageContent: () => ({}),
        settingsPageLifetime: () => pageState,
        settingsPalette: () => ({ onlineDot: '#0a0', offlineDot: '#999', rowHover: '#eee', chevron: '#666' }),
        settingsPullToRefresh: (fn: () => void) => fn,
      },
      './settings-search-core': settingsSearchCore,
      './settings-target': { SettingsTarget: 'SettingsTarget' },
      './settings-opencode-core': settingsOpencodeCore,
    });

    const tree = SettingsOpenCode({
      page: 'global-config',
      target: 'opencode.global-config',
      directory: '/workspace/demo',
      active: true,
      onOpen,
      onBack: vi.fn(),
      onConnect: vi.fn(),
    });
    await flush();

    expect(calls.some(c => c.path === '/api/config/global/yuri' && c.method === 'GET')).toBe(true);
    expect(calls.some(c => c.path.includes('/api/config/global/opencode'))).toBe(false);

    const nodes = rt.collectNodes(tree);
    const globalTarget = nodes.find(n => n.type === 'SettingsTarget' && n.props.id === 'yuri.global-config');
    expect(globalTarget?.props.target).toBe('yuri.global-config');
    const groupLabels = nodes.filter(n => n.type === 'SettingsGroup').map(n => n.props.label);
    expect(groupLabels).toContain('Yuri 全局配置');
    expect(groupLabels).toContain(zhCN['settings.page.mcp.title']);

    const fileRow = nodes.find(n => n.type === 'SettingsRow' && n.props.label === 'yuri.jsonc');
    expect(fileRow).toBeDefined();

    const editor = nodes.find(n => n.props.testID === 'settings-opencode-global-editor');
    expect(editor?.props.accessibilityLabel).toBe('yuri.jsonc');
    expect(editor?.props.value).toBe(stored);
    const ref = { focus: vi.fn(), setSelections: vi.fn(), revealPosition: vi.fn() };
    (editor!.props.editorRef as (node: typeof ref) => void)(ref);
    (editor!.props.onChange as (next: string) => void)('{\n  "plugins": [\n    "first"\n    "second"\n  ]\n}');
    const broken = rt.collectNodes(tree);
    expect(broken.find(n => n.props.testID === 'settings-opencode-global-save')?.props.disabled).toBe(true);
    const errors = broken.filter(n => n.props.testID === 'settings-yuri-jsonc-error');
    expect(errors).toHaveLength(1);
    const [errorButton] = errors;
    expect(rt.collectNodes(fileRow!.children)).toContain(errorButton);
    expect(errorButton?.props.accessibilityLabel).toBe('第 3 行，第 12 列 · 缺少逗号');
    (errorButton!.props.onPress as () => void)();
    expect(ref.revealPosition).toHaveBeenCalledWith({ line: 2, column: 11 }, true);
    (editor!.props.onFocus as () => void)();
    expect(bind).toHaveBeenCalledWith('mod+s', expect.any(Function), { when: 'always', forFocus: true });
    const shortcut = bind.mock.calls[0]![1];
    shortcut();
    expect(ref.revealPosition).toHaveBeenCalledTimes(2);
    expect(calls.some(c => c.method === 'PUT')).toBe(false);
    expect(editor?.props.diagnostics).toMatchObject([{ severity: 'error', range: { start: { line: 2, column: 11 } } }]);
    (editor!.props.onChange as (next: string) => void)('{\n  "model": "openai/gpt-5"\n}\n');
    expect(editor?.props.diagnostics).toEqual([]);
    expect(rt.collectNodes(tree).some(n => n.props.testID === 'settings-yuri-jsonc-error')).toBe(false);

    const saveBtn = rt.collectNodes(tree).find(n => n.props.testID === 'settings-opencode-global-save');
    expect(saveBtn?.props.disabled).toBe(false);
    (saveBtn!.props.onPress as () => void)();
    await flush();

    expect(calls).toContainEqual({
      path: '/api/config/global/yuri',
      method: 'PUT',
      body: { content: '{\n  "model": "openai/gpt-5"\n}\n' },
    });
    expect(calls.some(c => c.path.includes('/api/config/global/opencode'))).toBe(false);

    (editor!.props.onChange as (next: string) => void)('{"plugins": ["demo"]}');
    shortcut();
    await flush();
    expect(stored).toBe('{"plugins": ["demo"]}');
    (editor!.props.onBlur as () => void)();
    expect(unbind).toHaveBeenCalledTimes(1);

    // MCP toggle, add, and edit remain functional
    const toggleBtn = rt.collectNodes(tree).find(n => n.props.testID === 'settings-opencode-mcp-toggle-context7');
    expect(toggleBtn).toBeDefined();
    (toggleBtn!.props.onPress as () => void)();
    await flush();
    expect(calls.some(c => c.path.startsWith('/api/experimental/mcp/context7/disconnect') && c.method === 'POST')).toBe(true);

    const addBtn = rt.collectNodes(tree).find(n => n.props.testID === 'settings-opencode-mcp-add');
    (addBtn!.props.onPress as () => void)();
    expect(onOpen).toHaveBeenCalledWith({ page: 'mcp', directory: '/workspace/demo', create: true });

    const editBtn = rt.collectNodes(tree).find(n => n.props.testID === 'settings-opencode-mcp-edit-context7');
    (editBtn!.props.onPress as () => void)();
    expect(onOpen).toHaveBeenCalledWith({ page: 'mcp', directory: '/workspace/demo', entity: 'context7' });
  });

  it('renders Yuri Global Config title and page for both global-config and legacy opencode routes in SettingsPage', () => {
    const rt = createReactiveRuntime();
    const { SettingsPage } = rt.evalModule<typeof import('./settings')>('settings.tsx', {
      nsh: {
        cleanup: () => {},
        computed: (fn: () => unknown) => fn,
        effect: () => {},
        keymap: { bind: () => () => {} },
        lifecycle: () => 'active',
        nativeComponent: () => 'NativeSearch',
        platform: { os: 'macos', desktop: true },
        Scroll: 'Scroll',
        signal: rt.signal,
        Text: 'Text',
        untracked: <T>(fn: () => T) => fn(),
        View: 'View',
      },
      './appearance-colors': { colorScheme: () => 'dark', token: (k: string) => k },
      'nsh/updater': { runningPackage: () => null, shellInfo: () => null },
      './outer-header': { createOuterHeaderCollapse: () => ({ onScroll: () => {} }), OuterHeader: 'OuterHeader', outerHeaderOverlap: () => ({}) },
      './outer-header-core': { outerHeaderContentTop: () => 0 },
      './appearance': { nativeAppearance: { current: () => null }, nativeChatTextStyle: () => ({}), nativeDensity: () => ({ settings: { row: {}, rowColumns: {}, navigationDividerInset: 0, dividerInset: 0 }, pages: { settingsHome: { paddingTop: 0 } } }) },
      'nsh/base': { Button: 'Button', Input: 'Input' },
      './navigation-inset': { androidNavigationHeaderTopInset: () => 0 },
      './navigation-page': { NavPage: 'NavPage' },
      './Icon': { Icon: 'Icon' },
      './i18n': { t: (key: keyof typeof zhCN) => zhCN[key] ?? key },
      './state': { app: { projects: () => [], bots: () => [] } },
      './kit': { createStore: rt.createStore },
      './settings-basics': { SettingsBasics: 'SettingsBasics' },
      './settings-collections': { SettingsCollection: 'SettingsCollection' },
      './settings-git': { SettingsGit: 'SettingsGit' },
      './settings-usage': { SettingsUsage: 'SettingsUsage' },
      './usage-insights': { UsageInsightsPage: 'UsageInsightsPage' },
      './settings-archive': { SettingsArchive: 'SettingsArchive' },
      './settings-magic-prompts': { SettingsMagicPrompts: 'SettingsMagicPrompts' },
      './settings-projects': { SettingsProjectsPage: 'SettingsProjectsPage' },
      './settings-preferences': { SettingsPreferences: 'SettingsPreferences' },
      './settings-general': { SettingsGeneral: 'SettingsGeneral' },
      './settings-opencode': { SettingsOpenCode: 'SettingsOpenCode' },
      './settings-swarm': { SettingsSwarm: 'SettingsSwarm' },
      './settings-memory': { SettingsMemory: 'SettingsMemory' },
      './settings-about': { SettingsAbout: 'SettingsAbout' },
      './settings-search-core': settingsSearchCore,
      './settings-controls': {
        createSettingsHeader: () => ({ register: () => () => {}, render: () => null }),
        SETTINGS_ICON_TONES: {},
        settingsCanvasStyle: () => ({}),
        settingsCardStyle: () => ({}),
        SettingsGroup: 'SettingsGroup',
        SettingsIconTile: 'SettingsIconTile',
        settingsPalette: () => ({}),
        SettingsRow: 'SettingsRow',
        settingsSearchSurfaceStyle: () => ({}),
      },
      './settings-entries': settingsEntries,
    });

    for (const routePage of ['global-config', 'opencode'] as const) {
      const tree = SettingsPage({
        page: routePage,
        onOpen: vi.fn(),
        onBack: vi.fn(),
        onConnect: vi.fn(),
      });
      const nodes = rt.collectNodes(tree);
      const navPage = nodes.find(n => n.type === 'NavPage');
      expect(navPage?.props.title).toBe('Yuri 全局配置');
      expect(nodes.some(n => n.type === 'SettingsOpenCode')).toBe(true);
      expect(nodes.some(n => n.type === 'SettingsBasics')).toBe(false);
    }
  });

  it('keeps plugin settings reads, mutations, and updates on /api/config/plugins* and /api/plugin* without touching OpenCode global config', async () => {
    const requestedPaths: string[] = [];
    const send = vi.fn(async (reqPath: string, method = 'GET') => {
      requestedPaths.push(`${method} ${reqPath}`);
      if (reqPath.startsWith('/api/config/plugins/registry')) {
        return { results: [{ spec: 'demo-plugin@1.0.0', kind: 'npm-ok', hasUpdate: true, name: 'demo-plugin', latestVersion: '1.1.0' }] };
      }
      if (reqPath.startsWith('/api/config/plugins/entry/')) {
        return { success: true };
      }
      if (reqPath.startsWith('/api/config/plugins')) {
        return {
          entries: [{ id: 'entry-1', spec: 'demo-plugin@1.0.0', scope: 'user', sourcePath: '/yuri/yuri.jsonc' }],
          files: [],
        };
      }
      if (reqPath.startsWith('/api/plugin')) {
        return { data: [] };
      }
      throw new Error(`Unexpected plugin request: ${method} ${reqPath}`);
    });

    const rows = await settingsProtocol.readSettingsCollection(send, 'plugins');
    expect(rows).toHaveLength(1);
    const createMutation = settingsProtocol.settingsMutation('plugins', '', { spec: 'demo-plugin@latest', scope: 'user', options: { enabled: true } }, true);
    expect(createMutation).toEqual({
      path: '/api/config/plugins/entry',
      method: 'POST',
      body: { spec: 'demo-plugin@latest', scope: 'user', options: { enabled: true } },
    });
    const patchMutation = settingsProtocol.settingsMutation('plugins', 'entry-1', { spec: 'demo-plugin@1.1.0', scope: 'user' }, false);
    expect(patchMutation).toEqual({
      path: '/api/config/plugins/entry/entry-1',
      method: 'PATCH',
      body: { spec: 'demo-plugin@1.1.0', scope: 'user' },
    });

    const updates = createCollectionPluginUpdates(send, () => true);
    await updates.update(rows);
    await updateNativePlugin(
      send,
      { kind: 'package', target: 'demo-plugin@1.0.0' },
      'entry-1',
      { spec: 'demo-plugin@1.0.0', kind: 'npm-ok', hasUpdate: true, name: 'demo-plugin', latestVersion: '1.1.0' },
      undefined,
      () => true,
    );

    expect(requestedPaths.length).toBeGreaterThan(0);
    for (const entry of requestedPaths) {
      expect(entry).not.toContain('/api/config/global/opencode');
      expect(entry).not.toContain('/api/fs/');
      expect(entry).not.toContain('opencode.json');
    }

    // Static check that plugin settings files never directly read/write /api/config/global/opencode
    for (const file of [
      'settings-collection-plugins.tsx',
      'settings-collection-plugins-core.ts',
      'settings-plugin-runtime.tsx',
      'settings-plugin-runtime-core.ts',
    ]) {
      const content = readFileSync(path.join(root, file), 'utf8');
      expect(content, file).not.toContain('/api/config/global/opencode');
      expect(content, file).not.toContain('opencode.json');
    }
  });
});
