import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import * as model from './model';
import { nativeLayoutDensity } from './native-density';
import * as runtimeScope from './runtime-scope';
import * as settingsProtocol from './settings-protocol';
import * as collectionsCore from './settings-collections-core';
import * as collectionOperations from './settings-collection-operations';
import * as collectionJSONC from './settings-collection-jsonc';
import * as collectionScope from './settings-collection-scope';
import * as settingsSearch from './settings-search-core';
import * as pluginRuntime from './settings-plugin-runtime-core';

type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
const root = path.dirname(fileURLToPath(import.meta.url));

function sourceSignal<T>(value: T) {
  const subscribers = new Set<() => void>();
  const read = () => value;
  return Object.assign(read, {
    set(next: T) { value = next; subscribers.forEach(fn => fn()); },
  });
}

function collectNodes(node: unknown, out: Node[] = []): Node[] {
  if (!node) return out;
  if (typeof node === 'function') return collectNodes((node as () => unknown)(), out);
  if (Array.isArray(node)) { node.forEach(item => collectNodes(item, out)); return out; }
  if (typeof node === 'object' && 'type' in node && 'props' in node) {
    const entry = node as Node;
    if (entry.type === 'If' && !entry.props.when) return out;
    out.push(entry);
    if (entry.props.actions) collectNodes(entry.props.actions, out);
    if (entry.type === 'Each' && Array.isArray(entry.props.of) && typeof entry.children[0] === 'function') {
      const items = entry.props.of as unknown[];
      const fn = entry.children[0] as (item: () => unknown, index: () => number) => unknown;
      items.forEach((item, index) => collectNodes(fn(() => item, () => index), out));
    } else {
      entry.children.forEach(child => collectNodes(child, out));
    }
  }
  return out;
}

const reactiveJsxProps: ts.TransformerFactory<ts.SourceFile> = context => source => {
  const visit: ts.Visitor = node => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'jsx') {
      const args = node.arguments.map(arg => ts.visitNode(arg, visit) as ts.Expression);
      if (args[1] && ts.isObjectLiteralExpression(args[1])) {
        args[1] = ts.factory.updateObjectLiteralExpression(args[1], args[1].properties.map(prop => ts.isPropertyAssignment(prop)
          ? ts.factory.createGetAccessorDeclaration(undefined, prop.name, [], undefined, ts.factory.createBlock([ts.factory.createReturnStatement(prop.initializer)]))
          : prop));
      }
      return ts.factory.updateCallExpression(node, node.expression, node.typeArguments, args);
    }
    return ts.visitEachChild(node, visit, context);
  };
  return ts.visitNode(source, visit) as ts.SourceFile;
};

it('preserves trailing and blank newlines in MCP multiline command input and attaches stable keys to Each loops', async () => {
  const posts: Array<{ path: string; method: string; body: unknown }> = [];
  const request = async (reqPath: string, method = 'GET', body?: unknown) => {
    posts.push({ path: reqPath, method, body });
    return {};
  };
  const scope = { hostID: 'h', lease: '1' };
  const modules: Record<string, unknown> = {
    nsh: {
      signal: sourceSignal,
      cleanup: () => {},
      effect: (work: () => void) => work(),
      untracked: (work: () => unknown) => work(),
      lifecycle: () => 'active',
      Scroll: 'Scroll',
      Text: 'Text',
      View: 'View',
    },
    'nsh/base': Object.fromEntries(['AlertDialog', 'Button', 'Input', 'Select', 'TextView'].map(k => [k, k])),
    './native-select': { NativeSelect: 'Select' },
    './native-switch': { NativeSwitch: 'Switch' },
    './appearance': { nativeCodeTextViewStyles: () => ({}), nativeDensity: () => nativeLayoutDensity(100) },
    './native-editor-style': { nativeEditorTextStyle: () => ({}) },
    './i18n': { t: (key: string) => key },
    './model': model,
    './settings-protocol': settingsProtocol,
    './state': { captureHostRequest: () => request, captureHostOperation: () => ({ generation: 1, scope, current: () => true, request }), epoch: () => 1, app: { connection: () => ({ id: 'h', url: 'https://h.invalid', authorizationID: 'a' }), runtimeScope: () => scope } },
    './runtime-scope': runtimeScope,
    './Icon': { Icon: 'Icon' },
    './navigation-actions': { navigationIconActionClass: () => '' }, './error-notice': { NativeToast: 'NativeToast' },
    './navigation-inset': { androidNavigationHeaderTopInset: () => 0 },
    './settings-collections-core': collectionsCore,
    './settings-collection-operations': collectionOperations,
    './settings-search-core': settingsSearch,
    './settings-collection-scope': collectionScope,
    './settings-collection-jsonc': collectionJSONC,
    './settings-collection-kv': { SettingsCollectionKV: 'SettingsCollectionKV' },
    './settings-collection-picker': { SettingsCollectionPicker: 'SettingsCollectionPicker' },
    './settings-collection-plugins': { SettingsCollectionPlugins: 'SettingsCollectionPlugins' },
    './settings-collection-directory': { SettingsCollectionDirectory: 'SettingsCollectionDirectory' },
    './native-sheet': { NativeSheet: 'NativeSheet' },
    './settings-providers': { SettingsProviders: 'SettingsProviders' },
    './settings-skill-files': { SettingsSkillFiles: 'SettingsSkillFiles' },
    './settings-permissions': { SettingsPermissions: 'SettingsPermissions', SettingsSavedPermissions: 'SettingsSavedPermissions' },
    './settings-mcp-live': { SettingsMcpLive: 'SettingsMcpLive' },
    './settings-plugin-runtime': { SettingsPluginRuntime: 'SettingsPluginRuntime' },
    './settings-plugin-runtime-core': pluginRuntime,
    './settings-mcp-import': { SettingsMcpImport: 'SettingsMcpImport' },
    './confirm-dialog': { showNativeConfirm: async () => ({ action: 'confirm' }) },
    './native-action-menu': { NativeActionMenuButton: 'NativeActionMenuButton', showNativeActionSheet: async () => ({ action: null }) },
  };
  const jsx = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props: props ?? {}, children });
  const evaluate = <T,>(filename: string): T => {
    const exports: Record<string, unknown> = {};
    const code = ts.transpileModule(readFileSync(path.join(root, filename), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx', jsxFragmentFactory: 'Fragment' },
      transformers: { after: [reactiveJsxProps] },
    }).outputText;
    vm.runInNewContext(code, { exports, jsx, If: 'If', Each: 'Each', Fragment: 'Fragment', require: (id: string) => { if (!(id in modules)) throw new Error('Unexpected dep ' + id); return modules[id]; } });
    return exports as T;
  };
  const loadKit = (mods: Record<string, unknown>) => {
    const nshMod = { batch: (fn: () => void) => fn(), computed: (fn: (prev?: unknown) => unknown) => { let v: unknown; return () => (v = fn(v)); }, host: { on: () => () => {} }, Storage: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} }, ...(mods.nsh as object) };
    const kitMods: Record<string, unknown> = { nsh: nshMod, '../confirm-dialog': mods['./confirm-dialog'] ?? { showNativeConfirm: async () => ({ action: 'cancel' }) }, '../state': mods['./state'], '../settings-protocol': mods['./settings-protocol'], '../model': mods['./model'] ?? {}, '../runtime-scope': mods['./runtime-scope'] ?? {}, '../runtime': mods['./runtime'] ?? { observeRemoteEvents: () => () => {} } };
    const run = (rel: string) => {
      const out = ts.transpileModule(readFileSync(path.join(root, 'kit', rel), 'utf8'), { fileName: rel, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText;
      const exp: Record<string, unknown> = {};
      vm.runInNewContext(out, { exports: exp, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, require: (id: string) => { if (id in kitMods) return kitMods[id]; throw new Error('Unexpected kit dep: ' + id); } });
      return exp;
    };
    for (const name of ['store', 'scope', 'primitives', 'query', 'form']) kitMods[`./${name}`] = run(`${name}.ts`);
    return run('index.ts');
  };
  modules['./kit'] = loadKit(modules);
  modules['./appearance-colors'] = modules.nsh;
  modules['./gui-live-refresh'] = { notifyGuiPluginsChanged: () => {} };
  modules['./glass-surface'] = { hasMacGlass: () => false };
  modules['./desktop-theme'] = {};
  modules['./settings-controls'] = evaluate('./settings-controls.tsx');
  const { SettingsCollection } = evaluate<typeof import('./settings-collections')>('./settings-collections.tsx');

  const renderTree = SettingsCollection({ page: 'mcp', create: true, onOpen: () => {}, onBack: () => {} } as never) as unknown as Node;

  const commandInput = () => {
    const wrapper = collectNodes(renderTree).find(n => n.props.testID === 'settings-mcp-command');
    if (!wrapper) return undefined;
    if (typeof wrapper.type === 'function') {
      const rendered = (wrapper.type as (p: Record<string, unknown>) => unknown)(wrapper.props);
      return collectNodes(rendered).find(n => n.props.testID === 'settings-mcp-command');
    }
    return wrapper;
  };
  await vi.waitFor(() => expect(commandInput()?.props).toMatchObject({ value: '', multiline: true, disabled: false }));

  const command = 'npx\n\n@fixture/mcp\n';
  (commandInput()!.props.onChange as (event: { value: string }) => void)({ value: command });
  expect(commandInput()?.props.value).toBe(command);

  const nameWrapper = collectNodes(renderTree).find(n => typeof n.type === 'function' && n.props.accessibilityLabel === 'settings.mcp.page.server.name');
  const nameRendered = collectNodes((nameWrapper!.type as (p: Record<string, unknown>) => unknown)(nameWrapper!.props)).find(n => n.type === 'Input');
  (nameRendered!.props.onChange as (event: { value: string }) => void)({ value: 'fixture-server' });
  expect(collectNodes(renderTree).find(n => n.props.accessibilityLabel === 'settings.mcp.page.server.name')?.props.value).toBe('fixture-server');

  const typeChoice = collectNodes(renderTree).find(n => typeof n.type === 'function' && n.props.label === 'settings.mcp.page.server.transportMode' && Array.isArray(n.props.items));
  const typeRendered = collectNodes((typeChoice!.type as (p: Record<string, unknown>) => unknown)(typeChoice!.props)).find(n => n.type === 'Select');
  (typeRendered!.props.onChange as (event: { value: string }) => void)({ value: 'remote' });
  expect(commandInput()).toBeUndefined();
  const eachKeys = () => collectNodes(renderTree)
    .filter(n => n.type === 'Each' && Array.isArray(n.props.of) && typeof n.props.key === 'function')
    .map(n => (n.props.of as unknown[]).map(n.props.key as (item: unknown) => string));
  expect(eachKeys()).toEqual([
    ['clientId', 'clientSecret', 'scope', 'redirectUri'],
    ['environment', 'headers'],
  ]);
  (typeRendered!.props.onChange as (event: { value: string }) => void)({ value: 'local' });
  expect(eachKeys()).toEqual([['environment']]);
  expect(commandInput()?.props.value).toBe(command);

  // Save and Done are round SettingsConfirmButton actions identified by their label.
  const saveBtn = collectNodes(renderTree).find(n => n.props.label === 'settings.plugins.page.action.save' && typeof n.props.onPress === 'function');
  expect(saveBtn?.props.disabled).toBe(false);
  (saveBtn!.props.onPress as () => void)();
  await vi.waitFor(() => {
    expect(collectNodes(renderTree).some(n => n.props.label === 'gitView.common.done')).toBe(true);
  });
  expect(posts.filter(p => p.method !== 'GET')).toMatchObject([{
    path: '/api/config/mcp/fixture-server',
    method: 'POST',
    body: { type: 'local', command: ['npx', '@fixture/mcp'] },
  }]);
});
