import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { bindContactAttachmentRead, bindResourceRead, bindResourceStat } from './resources-request';
import { createResourceWatcher } from './resources-watcher';
import * as resourcesModel from './resources-model';
import * as mediaSave from './native-media-save-core';
import type { ContactAttachment } from './model';
import * as scopeModule from './runtime-scope';
import { bindResourceWebPreview, resourceWebPreviewIntent } from './resource-web-preview';
import { createResourceGuiFile } from './resources-gui';
import type { bindNativeGuiPluginPreview } from './gui-plugin-native-context-factory';

const scope = (hostID = 'A', suffix = '1') => ({ hostID, lease: `00000000-0000-4000-8000-${suffix.padStart(12, '0')}` });
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
test('resource reader retains a copied constructor receipt and never upgrades null authority', async () => {
  const receipt = scope(), call = vi.fn(async () => ({ lease: 'resource-lease' }));
  const read = bindResourceRead(receipt, call);
  receipt.hostID = 'B'; receipt.lease = scope('B', '2').lease;
  await read('/fixture/file', 'read-1'); await read('/fixture/file', 'read-2');
  expect(call.mock.calls.map(([, body]) => body.expectedHost)).toEqual([scope(), scope()]);
  const absentCall = vi.fn();
  await expect(bindResourceRead(null, absentCall)('/fixture/file', 'read-3')).rejects.toThrow('scope_required');
  expect(absentCall).not.toHaveBeenCalled();
});

type Node = { type: string; props: Record<string, unknown>; children: unknown[] };
/** Execute production component constructors/event handlers with declaration-only
 * JSX/signals, not an NSH engine. Native calls are an in-memory spy. */
function fixture(preloaded?: Record<string, unknown>, os = 'ios', whitelist: readonly string[] = ['eficy']) {
  let receipt: scopeModule.RuntimeScope | null = scope(), generation = 1, activeLifecycle = 'active';
  const cleanups: Array<() => void> = [], effects: Array<() => void> = [];
  let resolve!: (value: unknown) => void, reject!: (cause: Error) => void;
  const call = vi.fn((name: string, _body: Record<string, unknown>): Promise<unknown> => name === 'resources.read'
    ? new Promise((yes, no) => { resolve = yes; reject = no; }) : Promise.resolve(true));
  const request = vi.fn<(path: string) => Promise<unknown>>(async () => ({ isFile: true, size: 100, mtimeMs: 1, isBinary: false }));
  let presentation: Promise<unknown> | undefined;
  call.mockImplementation((name: string) => name === 'resources.read' ? new Promise((yes, no) => { resolve = yes; reject = no; }) : name === 'resources.present' && presentation ? presentation : Promise.resolve(true));
  const bind = vi.fn(() => request);
  let loaded = false;
  const signal = (initial: unknown) => { let value = initial === null && preloaded && !loaded ? (loaded = true, preloaded) : initial; const read = () => value; read.set = (next: unknown) => { value = next; }; return read; };
  const model = {
    ...resourcesModel,
    resourcePath: (value: string) => value, resourceName: (value: string) => value.split('/').pop(), resourceWithin: () => true,
    resourceFence: (epoch: () => number) => { let turn = 0; return { cancel: () => { turn++; }, begin: () => { const token = ++turn, at = epoch(); return () => token === turn && at === epoch(); } }; },
  };
  const guiFactory = vi.fn<typeof bindNativeGuiPluginPreview>(() => { throw new Error('Canonical GUI appearance is not supplied by this native-resource fixture'); });
  const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'resources.tsx'), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'Fragment' } }).outputText;
  const exports: Record<string, (props: Record<string, unknown>) => Node> = {};
  const modules: Record<string, unknown> = {
    './mobile-press-motion': { mobilePressClass: () => '' },
    nsh: { signal, computed: (fn: () => unknown) => fn, cleanup: (fn: () => void) => cleanups.push(fn), effect: (fn: () => void) => effects.push(fn), untracked: (fn: () => void) => fn(), lifecycle: () => activeLifecycle, reduceMotion: () => false, colorScheme: () => 'dark', locale: () => 'ja', token: () => '#888888',
      host: { on: () => () => {} }, platform: { os }, safeArea: () => ({ top: 0, bottom: 0, left: 0, right: 0 }), windowSize: () => ({ width: 390, height: 844 }),
      View: 'View', Text: 'Text', Button: 'Button', Scroll: 'Scroll', Image: 'Image', List: 'List', Clipboard: { writeText: vi.fn() } },
    './kit': {
      createActive: (active: () => boolean = () => true, requireLifecycle = true) => {
        const alive = signal(true);
        cleanups.push(() => alive.set(false));
        return () => Boolean(alive()) && active() && (!requireLifecycle || activeLifecycle === 'active');
      },
      createTimeout: () => {
        let handle: ReturnType<typeof setTimeout> | undefined;
        const clear = () => { if (handle !== undefined) { clearTimeout(handle); handle = undefined; } };
        cleanups.push(clear);
        return { clear, schedule: (fn: () => void, ms: number) => { clear(); handle = setTimeout(() => { handle = undefined; fn(); }, Math.max(0, ms)); }, active: () => handle !== undefined };
      },
      createStore: <T extends Record<string, unknown>>(initial: T) => {
        const entries = Object.fromEntries(Object.keys(initial).map(k => [k, signal(initial[k])])) as Record<string, ReturnType<typeof signal>>;
        const set = (keyOrPartial: string | Partial<T> | ((p: T) => Partial<T>), val?: unknown) => {
          if (typeof keyOrPartial === 'string') {
            const sig = entries[keyOrPartial]; if (!sig) return;
            sig.set(typeof val === 'function' ? (val as (p: unknown) => unknown)(sig()) : val); return;
          }
          const patch = typeof keyOrPartial === 'function' ? keyOrPartial(Object.fromEntries(Object.keys(entries).map(k => [k, entries[k]()])) as T) : keyOrPartial;
          for (const [k, v] of Object.entries(patch ?? {})) entries[k]?.set(v);
        };
        return [entries, Object.assign(set, { peek: () => Object.fromEntries(Object.keys(entries).map(k => [k, entries[k]()])), reset: (next?: Partial<T>) => set({ ...initial, ...next }) })];
      },
    },
    'nsh/base': { Button: 'Button', Editor: 'Editor', Input: 'Input', TextView: 'TextView' },
    '../ui/src/lib/formatFileSize': { formatFileSize: (size: number) => `${size} B` },
    '../ui/src/lib/markdown/frontmatter': { stripLeadingFrontmatter: (value: string) => value },
    './message-text': { NativeMessageText: 'TextView' },
    './transcript-body-markdown': { nativeMarkdownTableStyles: () => ({}) },
    './global-speech': { bindGlobalSpeechSurface: () => null, getGlobalSpeech: () => ({ visible: () => false, registerFollowResume: () => () => {} }) },
    './speech': { createNativeSpeech: () => null, createNativeSpeechFollow: () => null, NativeSpeechAction: 'NativeSpeechAction', NativeSpeechFollowButton: 'NativeSpeechFollowButton' },
    './error-notice': { NativeToast: 'NativeToast' },
    './attachment-card': { NativeAttachmentCard: 'NativeAttachmentCard' },
    './attachment-presentation': { nativeMarkdownLink: () => null },
    './file-type-icon': { NativeFileTypeIcon: 'NativeFileTypeIcon' },
    './file-preview-unavailable': { NativeFilePreviewUnavailable: 'NativeFilePreviewUnavailable', fileNonPreviewableArtworkSource: () => 'data:image/svg+xml,' },
    './navigation-actions': { navigationIconActionClass: () => '' },
    './subview-navigation': { hasUIKitNavigation: () => false, SubviewNavigation: 'SubviewNavigation' },
    './runtime': { native: call, bindRequest: bind },
    './state': { app: { runtimeScope: () => receipt, connection: () => ({ id: receipt?.hostID, url: 'https://fixture.invalid' }) }, epoch: () => generation },
    './runtime-scope': scopeModule, './resources-request': { bindResourceRead, bindContactAttachmentRead, bindResourceStat }, './resources-model': model,
    './resources-watcher': { createResourceWatcher },
    './resource-svg': { ResourceSVGImage: 'NativeSVGImage' },
    './resource-raster-presentation': { ResourceRasterPresentation: 'NativeRasterImage' },
    './direct-resource-preview': { DirectResourcePreview: 'DirectResourcePreview' },
    './native-image-preview': { NativeContentImage: 'NativeContentImage' },
    './native-media-save-core': mediaSave,
    './native-media-save': { createNativeMediaSaver: () => async () => 'saved' },
    './Icon': { Icon: 'Icon' },
    './resource-html-viewer': { ResourceHtmlViewer: 'HTMLViewer' },
    './resource-html-native': { ResourceHTMLView: 'HTMLNative', ResourceHTMLPresentationAnchor: 'HTMLPresentationAnchor' },
    './wide-layout': { paneSize: () => ({ width: 390, height: 844 }) },
    './i18n': { t: (key: string) => key, language: () => 'system' }, './appearance': { nativeChatTextStyle: () => ({}), nativeCodeTextViewStyles: () => ({}), nativeAppearance: { current: () => null } },
    './resources-gui': { createResourceGuiFile }, './gui-plugin-native-context-factory': { bindNativeGuiPluginPreview: guiFactory },
    './gui-apps-sheet': { GuiPreviewContent: 'GuiPreviewContent', GuiAppsLoading: 'GuiAppsLoading' },
    './gui-file-hints': {
      primeGuiFileWhitelist: () => {},
      guiFileWhitelisted: (_host: string, name: string) => whitelist.some(ext => name.toLowerCase().endsWith('.' + ext)),
      removeGuiFileFromWhitelist: () => {},
    },
    './resource-web-preview': { bindResourceWebPreview, resourceWebPreviewIntent }, './model': { id: () => 'fixture-read-id', record: (value: unknown) => value },
  };
  const render = (type: string | ((props: Record<string, unknown>) => Node), props: Record<string, unknown> | null, ...children: unknown[]): Node => {
    if (typeof type === 'function') return type({ ...props, children: children.length === 1 ? children[0] : children });
    if (type === 'Each') {
      const values = props?.of as unknown[];
      return { type, props: props ?? {}, children: values.map(value => (children[0] as (accessor: () => unknown) => Node)(() => value)) };
    }
    return { type, props: props ?? {}, children };
  };
  runInNewContext(compiled, { exports, require: (name: string) => { if (!(name in modules)) throw new Error(`Unexpected import ${name}`); return modules[name]; },
    h: render, If: 'If', Each: 'Each', Fragment: 'Fragment', setTimeout, clearTimeout });
  const allNodes = (node: unknown): Node[] => !node || typeof node !== 'object' || !('children' in node) ? [] : [node as Node, ...(node as Node).children.flat(Infinity).flatMap(allNodes), ...allNodes((node as Node).props.else)];
  const nodes = (node: unknown): Node[] => {
    if (!node || typeof node !== 'object' || !('children' in node)) return [];
    const current = node as Node;
    if (current.type === 'If') return current.props.when
      ? [{ ...current, props: { ...current.props, else: undefined } }, ...current.children.flat(Infinity).flatMap(nodes)]
      : [{ ...current, children: [] }, ...nodes(current.props.else)];
    return [current, ...current.children.flat(Infinity).flatMap(nodes), ...nodes(current.props.else)];
  };
  return {
    mount: (props: Record<string, unknown> = {}) => exports.ResourcePreview({ directory: '/fixture', path: '/fixture/file', ...props }), call, request, bind, effects, cleanups, guiFactory,
    mountContact: (file: ContactAttachment, props: Record<string, unknown> = {}) => exports.ContactAttachmentPreview({ file, expectedHost: scope(), active: true, ...props }),
    mountBrowser: (props: Record<string, unknown> = {}) => exports.ResourcesBrowser({ directory: '/fixture', path: '/fixture/file', ...props }),
    nodes, allNodes,
    refresh: (node: Node) => { const button = nodes(node).find(value => value.type === 'Button' && (value.props.accessibilityLabel === 'mobile.files.refreshAria' || JSON.stringify(value.children).includes('mobile.files.refreshAria'))); if (!button) throw new Error('Refresh action missing'); return button.props.onPress as () => void; },
    scope: (value: scopeModule.RuntimeScope | null) => { receipt = value; }, epoch: () => { generation++; }, background: () => { activeLifecycle = 'background'; }, foreground: () => { activeLifecycle = 'active'; },
    resolve: (value: unknown) => resolve(value),
    reject: (cause: Error) => reject(cause),
    presentUntil: (pending: Promise<unknown>) => { presentation = pending; },
  };
}
const flush = async () => { for (let index = 0; index < 24; index++) await Promise.resolve(); };
test.each(['ios', 'android'])('%s passes a Windows image path intact to the host reader', async os => {
  const f = fixture(undefined, os);
  const path = resourcesModel.resourcePath(resourcesModel.resolveResourcePath('C:\\Temp\\图 1.png', 'D:/project'));
  f.mount({ directory: resourcesModel.resourceParent(path), path });
  f.effects.forEach(effect => effect()); await flush();
  expect(f.call.mock.calls.find(([name]) => name === 'resources.read')?.[1]).toMatchObject({ path: 'C:/Temp/图 1.png', expectedHost: scope() });
});
test.each([['android', true], ['android', false], ['ios', true], ['ios', false]] as const)('%s resource sheet reads source alongside the embedded GUI request, registry match=%s', async (os, matched) => {
  const f = fixture(undefined, os), sheetClose = vi.fn();
  let finish!: (result: { closed: true; matched: boolean }) => void;
  const waiting = new Promise<{ closed: true; matched: boolean }>(resolve => { finish = resolve; });
  f.call.mockImplementationOnce(() => waiting);
  f.guiFactory.mockImplementation(input => ({
    present: async intent => {
      await input.call('plugins.preview.present', intent);
      return waiting;
    },
    close: async () => {},
  }));
  f.mount({ path: '/fixture/report.eficy', sheetClose });
  f.effects.forEach(effect => effect()); await flush();
  expect(f.guiFactory.mock.calls[0][0].inlineOwner).toEqual(expect.any(String));
  expect(f.call.mock.calls.filter(([name]) => name === 'plugins.preview.present')).toEqual([['plugins.preview.present', { directory: '/fixture', path: '/fixture/report.eficy' }, { timeout: 0 }]]);
  expect(f.call.mock.calls.filter(([name]) => name === 'resources.read')).toHaveLength(1);
  finish({ closed: true, matched });
  for (let turn = 0; turn < 4; turn++) await flush();
  expect(sheetClose).toHaveBeenCalledTimes(matched ? 1 : 0);
  expect(f.call.mock.calls.filter(([name]) => name === 'resources.read')).toHaveLength(1);
});
test('iOS GUI file preview disables the 30s host.call timeout on present while keeping default timeout on close', async () => {
  const f = fixture(undefined, 'ios');
  f.call.mockResolvedValue({ closed: true, matched: true });
  f.guiFactory.mockImplementation(input => ({
    present: async intent => {
      await input.call('plugins.preview.present', intent);
      await input.call('plugins.preview.close', { expectedHost: scope(), owner: 'ios-owner' });
      return { closed: true, matched: true };
    },
    close: async () => {},
  }));
  f.mount({ path: '/fixture/report.eficy' });
  f.effects.forEach(effect => effect()); await flush();
  expect(f.call.mock.calls).toContainEqual(['plugins.preview.present', { directory: '/fixture', path: '/fixture/report.eficy' }, { timeout: 0 }]);
  expect(f.call.mock.calls.some(([name, args, options]) => name === 'plugins.preview.close' && args?.owner === 'ios-owner' && options === undefined)).toBe(true);
});
test('unchanged visible scope effect rerun does not bump guiCycle or interrupt an in-flight GUI preview', async () => {
  const f = fixture(undefined, 'android'), sheetClose = vi.fn();
  let finish!: (result: { closed: true; matched: boolean }) => void;
  const waiting = new Promise<{ closed: true; matched: boolean }>(resolve => { finish = resolve; });
  f.call.mockImplementationOnce(() => waiting);
  f.guiFactory.mockImplementation(input => ({
    present: async intent => {
      await input.call('plugins.preview.present', intent);
      return waiting;
    },
    close: async () => {},
  }));
  f.mount({ path: '/fixture/report.eficy', sheetClose });
  f.effects.forEach(effect => effect()); await flush();
  expect(f.guiFactory).toHaveBeenCalledTimes(1);
  // Simulate an unrelated app.connection() update with identical connection id / runtimeScope while visible.
  f.effects.forEach(effect => effect()); await flush();
  expect(f.guiFactory).toHaveBeenCalledTimes(1);
  expect(f.call.mock.calls.filter(([name]) => name === 'resources.read')).toHaveLength(1);
  // Original in-flight openGUI cycle still owns completion and closes the sheet when the preview finishes.
  finish({ closed: true, matched: true });
  for (let turn = 0; turn < 4; turn++) await flush();
  expect(sheetClose).toHaveBeenCalledTimes(1);
});
test('production ResourcePreview binds at construction; stale A-B-A cannot borrow a new lease', async () => {
  const f = fixture(), node = f.mount(), refresh = f.refresh(node);
  refresh(); expect(f.call.mock.calls[0]).toEqual(['resources.read', { path: '/fixture/file', requestId: 'fixture-read-id', expectedHost: scope() }]);
  f.resolve({ kind: 'text', lease: 'old-resource', text: 'fixture' }); await flush();
  f.scope(scope('B', '2')); f.scope(scope('A', '3'));
  refresh(); await flush();
  expect(f.call.mock.calls.filter(([name]) => name === 'resources.read')).toHaveLength(1);
  f.cleanups.forEach(fn => fn()); await flush();
  expect(f.call.mock.calls).toContainEqual(['resources.close', { lease: 'old-resource' }]);
  expect(f.call.mock.calls).toContainEqual(['resources.release', { lease: 'old-resource' }]);
});
test('production late result releases the old lease; background cancels the old requestId without acquiring a new scope', async () => {
  const f = fixture(), node = f.mount(); f.refresh(node)();
  f.background(); f.effects.forEach(fn => fn());
  expect(f.call.mock.calls).toContainEqual(['resources.cancel', { requestId: 'fixture-read-id' }]);
  f.resolve({ kind: 'text', lease: 'late-old', text: 'late' }); await flush();
  expect(f.call.mock.calls).toContainEqual(['resources.release', { lease: 'late-old' }]);
  expect(f.call.mock.calls.filter(([name]) => name === 'resources.read')).toHaveLength(1);
});
test('production null authority stays failclosed; inherited preview scope is not replaced by current app scope', async () => {
  const f = fixture(); f.scope(null); const missing = f.mount(); f.scope(scope());
  expect(missing.children).toEqual([]); expect(f.call).not.toHaveBeenCalled();
  const inherited = f.mount({ expectedHost: scope('B', '2') }); expect(inherited.children).toEqual([]); expect(f.call).not.toHaveBeenCalled();
});
test('new foreground owner accepts a new receipt while retained old refresh remains rejected', async () => {
  const f = fixture(), previous = f.refresh(f.mount());
  f.background(); f.epoch(); f.scope(null); f.effects.forEach(fn => fn());
  f.foreground(); f.scope(scope('A', '4'));
  previous(); await flush(); expect(f.call).not.toHaveBeenCalled();
  f.refresh(f.mount())();
  expect(f.call.mock.calls).toEqual([['resources.read', { path: '/fixture/file', requestId: 'fixture-read-id', expectedHost: scope('A', '4') }]]);
});
test('late result checks current native scope even before the cleanup effect runs', async () => {
  const f = fixture(); f.refresh(f.mount())();
  f.scope(scope('B', '2'));
  f.resolve({ kind: 'text', lease: 'late-before-effect', text: 'private old Host' }); await flush();
  expect(f.call.mock.calls).toContainEqual(['resources.release', { lease: 'late-before-effect' }]);
});
test('production Browser child keeps its inherited receipt; late Markdown image cannot borrow the current Host', async () => {
  const browser = fixture(), node = browser.mountBrowser();
  browser.refresh(node)();
  expect(browser.call.mock.calls[0][1].expectedHost).toEqual(scope());
  browser.scope(scope('B', '2')); browser.refresh(node)();
  expect(browser.call.mock.calls.filter(([name]) => name === 'resources.read')).toHaveLength(1);
  const markdown = fixture({ kind: 'text', lease: 'markdown-parent', text: '![fixture](image.png)' });
  const parent = markdown.mount({ path: '/fixture/note.md' });
  const text = markdown.nodes(parent).find(value => value.type === 'TextView');
  expect(text).toBeDefined();
  markdown.scope(scope('B', '2'));
  const image = (text!.props.renderImage as (input: { src: string }) => Node)({ src: 'image.png' });
  expect(image.type).toBe('Each'); expect(image.children).toEqual([]);
  expect(markdown.call).not.toHaveBeenCalled();
});
test('production HTML and Markdown loopback use their constructor receipt; background and retained callbacks stay closed', async () => {
  const html = fixture({ kind: 'text', lease: 'html', text: '<p>fixture</p>' });
  const node = html.mount({ path: '/fixture/index.html' });
  const viewer = html.nodes(node).find(value => value.type === 'HTMLViewer')!;
  const renderPreview = viewer.props.renderPreview as (mount: Record<string, unknown>) => Node;
  const mount = { owner: 'exact-html', identity: 'original', presentation: 'inline' };
  expect(renderPreview(mount).props.config).toEqual({ owner: 'exact-html', directory: '/fixture', path: '/fixture/index.html', lease: 'html', expectedHost: scope() });
  html.scope(scope('B', '2')); html.scope(scope('A', '3'));
  expect((renderPreview(mount).props.config as Record<string, unknown>).expectedHost).toEqual(scope());
  expect(html.call.mock.calls.filter(([name]) => name === 'resources.web.present')).toHaveLength(0);
  const markdown = fixture({ kind: 'text', lease: 'markdown', text: '[test](http://localhost:3000/)' });
  const text = markdown.nodes(markdown.mount({ path: '/fixture/note.md' })).find(value => value.type === 'TextView')!;
  const link = text.props.onLinkPress as (input: { url: string }) => void;
  link({ url: 'http://localhost:3000/' }); await flush();
  expect(markdown.call.mock.calls).toContainEqual(['resources.web.present', { kind: 'loopback', url: 'http://localhost:3000/', expectedHost: scope(), owner: 'fixture-read-id' }, { timeout: 0 }]);
  markdown.background(); link({ url: 'http://localhost:3000/' }); await flush();
  expect(markdown.call.mock.calls.filter(([name]) => name === 'resources.web.present')).toHaveLength(1);
  markdown.cleanups.forEach(fn => fn()); await flush();
  expect(markdown.call.mock.calls).toContainEqual(['resources.web.close', { expectedHost: scope(), owner: 'fixture-read-id' }]);
});
test('non-whitelisted files (e.g. .swift, .ts) and unloaded GUI state never launch GUI preview or loading banner', async () => {
  for (const [path, whitelist] of [
    ['/fixture/main.swift', ['eficy']],
    ['/fixture/app.ts', ['eficy']],
    ['/fixture/report.eficy', []],
  ] as const) {
    const f = fixture(undefined, 'ios', whitelist), sheetClose = vi.fn();
    const node = f.mount({ path, sheetClose });
    f.effects.forEach(effect => effect()); await flush();
    expect(f.guiFactory).not.toHaveBeenCalled();
    expect(f.call.mock.calls.filter(([name]) => name.startsWith('plugins.preview.'))).toEqual([]);
    expect(f.nodes(node).some(item => item.type === 'GuiAppsLoading')).toBe(false);
    expect(f.call.mock.calls.filter(([name]) => name === 'resources.read')).toHaveLength(1);
  }
});
test('production file effect captures GUI context from its original owner and never borrows a switched Host', async () => {
  const f = fixture(undefined, 'ios', ['not-eficy']); f.mount({ path: '/fixture/custom.not-eficy', sessionId: 'explicit-source' });
  f.effects.forEach(fn => fn()); await flush();
  expect(f.guiFactory).toHaveBeenCalledWith(expect.objectContaining({ expectedHost: scope(), appearanceScope: { hostID: 'A', generation: 1, url: 'https://fixture.invalid' }, systemMode: 'dark', locale: 'ja' }));
  expect(f.call.mock.calls.filter(([name]) => name === 'resources.read')).toHaveLength(1);
  f.scope(scope('B', '2')); f.effects.forEach(fn => fn()); await flush();
  expect(f.guiFactory).toHaveBeenCalledTimes(1);
  expect(f.call.mock.calls.every(([name]) => !name.startsWith('plugins.preview.'))).toBe(true); // No fake context fallback.
});
test('production targetLine still tries the GUI preview for whitelisted files while inline images keep their native lane', async () => {
  const f = fixture(undefined, 'ios', ['eficy']); f.mount({ path: '/fixture/report.eficy', targetLine: 3 }); f.effects.forEach(fn => fn()); await flush();
  expect(f.guiFactory).toHaveBeenCalledTimes(1);
  const inline = fixture(undefined, 'ios', ['eficy']); inline.mount({ path: '/fixture/report.eficy', guiPreview: false }); inline.effects.forEach(fn => fn()); await flush();
  expect(inline.guiFactory).not.toHaveBeenCalled();
});

const contactFile = (filename = 'note.md', mime = 'text/markdown'): ContactAttachment => ({
  type: 'file', kind: 'contact', hostID: 'A', assistantID: 'assistant-one', attachmentID: 'opaque-attachment',
  sha256: 'a'.repeat(64), size: 100, mime, filename, name: filename,
});
test.each([0, 7, Number.MAX_SAFE_INTEGER])('contact generation %s roundtrips intact with the captured Host and descriptor identity', async generation => {
  const call = vi.fn(async (_name: string, _body: Record<string, unknown>) => true), read = bindContactAttachmentRead(scope(), call), file = { ...contactFile(), generation };
  await read(file, 'generation-read');
  const body = call.mock.calls[0][1] as { source: { descriptor: Record<string, unknown> }; expectedHost: unknown };
  expect(body).toEqual({ source: { kind: 'contact', assistantID: file.assistantID, descriptor: {
    type: 'file', attachmentID: file.attachmentID, sha256: file.sha256, size: file.size, mime: file.mime, filename: file.filename, generation,
  } }, requestId: 'generation-read', expectedHost: scope() });
  file.generation = 9;
  expect(body.source.descriptor.generation).toBe(generation);
});
test('legacy contact descriptor remains absent-generation, without filling in zero or a runtime lease', async () => {
  const call = vi.fn(async (_name: string, _body: Record<string, unknown>) => true);
  await bindContactAttachmentRead(scope(), call)(contactFile(), 'legacy');
  expect(Object.hasOwn((call.mock.calls[0][1] as { source: { descriptor: object } }).source.descriptor, 'generation')).toBe(false);
});
test.each([null, true, false, [], [1], {}, '0', -1, .5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity])('invalid contact generation %j is rejected before native admission', async generation => {
  const call = vi.fn();
  const file = { ...contactFile(), generation } as unknown as ContactAttachment;
  await expect(bindContactAttachmentRead(scope(), call)(file, 'invalid-generation')).rejects.toThrow('invalid_contact_attachment_generation');
  expect(call).not.toHaveBeenCalled();
});
test('expired contact receipt exposes a close action without constructing a reader or upgrading scope', () => {
  for (const next of [null, scope('A', '2'), scope('B', '2')]) {
    const f = fixture(), close = vi.fn(); f.scope(next);
    const node = f.mountContact(contactFile(), { onClose: close });
    const branch = f.nodes(node).find(value => value.type === 'If' && value.props.when === true)!;
    expect(branch).toBeDefined();
    const message = (branch.children[0] as () => Node)();
    expect(JSON.stringify(message)).toContain('mobile.files.error.previewExpired');
    const button = f.nodes(message).find(value => value.type === 'Button')!;
    (button.props.onPress as () => void)(); expect(close).toHaveBeenCalledOnce();
    expect(f.call).not.toHaveBeenCalled(); expect(f.effects).toEqual([]);
  }
});
function button(f: ReturnType<typeof fixture>, node: Node, key: string) {
  const match = (value: Node) => value.type === 'Button' && (value.props.accessibilityLabel === key || JSON.stringify(value.children).includes(key));
  const result = f.nodes(node).find(match) ?? f.allNodes(node).find(match);
  if (!result) throw new Error('Missing resource action ' + key);
  return result.props.onPress as () => void;
}
test('contact preview reads the verified descriptor and never manufactures fs paths or GUI intents', async () => {
  const f = fixture(), file = contactFile(), node = f.mountContact(file);
  f.refresh(node)();
  expect(f.call.mock.calls).toEqual([['resources.read', {
    source: { kind: 'contact', assistantID: 'assistant-one', descriptor: { type: 'file', attachmentID: file.attachmentID, sha256: file.sha256, size: file.size, mime: file.mime, filename: file.filename } },
    requestId: 'fixture-read-id', expectedHost: scope(),
  }]]);
  f.resolve({ kind: 'text', lease: 'contact-content', text: '# Contact markdown' }); await flush();
  expect(f.guiFactory).not.toHaveBeenCalled();
  expect(f.nodes(node).some(value => value.type === 'Button' && (value.props.accessibilityLabel === 'mobile.files.copyPathAria' || JSON.stringify(value.children).includes('mobile.files.copyPathAria')))).toBe(false);
  f.cleanups.forEach(fn => fn()); await flush();
  expect(f.call.mock.calls).toContainEqual(['resources.close', { lease: 'contact-content' }]);
  expect(f.call.mock.calls).toContainEqual(['resources.release', { lease: 'contact-content' }]);
  expect(f.call.mock.calls.every(([name]) => ['resources.read', 'resources.cancel', 'resources.close', 'resources.release'].includes(name))).toBe(true);
});
test.each([
  ['markdown', 'note.md', 'text/markdown', { kind: 'text', text: '# Standalone\n![inline](data:image/png;base64,YQ==)' }],
  ['mime markdown', 'opaque-name', 'text/markdown', { kind: 'text', text: '# MIME Markdown' }],
  ['text', 'note.txt', 'text/plain', { kind: 'text', text: 'literal <script>unsafe()</script>' }],
  ['image', 'image.png', 'image/png', { kind: 'image', thumbnail: 'data:image/png;base64,YQ==' }],
  ['pdf', 'document.pdf', 'application/pdf', { kind: 'pdf', preview: 'quicklook' }],
  ['video', 'video.mp4', 'video/mp4', { kind: 'video', preview: 'avkit' }],
] as const)('contact %s reuses ResourceContent rendering and exact native lease save/share/preview actions', async (_kind, filename, mime, body) => {
  const f = fixture({ ...body, lease: 'verified-contact-lease', size: 100 }), node = f.mountContact(contactFile(filename, mime));
  if (body.kind === 'text') {
    if (mime === 'text/markdown') {
      const text = f.nodes(node).find(value => value.type === 'TextView')!;
      expect(text).toBeDefined();
      expect(text.props.markdown).toBe(body.text);
    } else {
      const editor = f.nodes(node).find(value => value.type === 'Editor')!;
      expect(editor).toBeDefined();
      expect(editor.props.value).toBe(body.text);
      expect(editor.props.readOnly).toBe(true);
    }
  } else if (body.kind === 'image') {
    const preview = f.nodes(node).find(value => value.type === 'NativeContentImage')!;
    expect(preview.props.src).toBe(body.thumbnail);
    const renderer = preview.props.renderImage as (fullscreen: boolean) => Node;
    expect(renderer(true)).toMatchObject({ type: 'NativeRasterImage', props: { config: { lease: 'verified-contact-lease', expectedHost: scope(), active: true } } });
  } else {
    const preview = f.nodes(node).find(value => value.type === 'Button' && (value.props.testID === 'resource-media-preview' || value.props.accessibilityLabel === 'mobile.files.html.fullscreenAria' || JSON.stringify(value.children).includes('mobile.files.html.fullscreenAria')))!;
    expect(preview).toBeDefined();
    (preview.props.onPress as () => void)(); await flush();
    expect(f.call.mock.calls).toContainEqual(body.kind === 'video' ? ['resources.present', { lease: 'verified-contact-lease', action: 'preview' }, { timeout: 0 }] : ['resources.present', { lease: 'verified-contact-lease', action: 'preview' }]);
  }
  button(f, node, 'sessions.scheduledTasks.editor.actions.save')(); await flush();
  button(f, node, 'sessions.sidebar.session.menu.share')(); await flush();
  const extra = body.kind === 'video' ? [{ timeout: 0 }] : [];
  expect(f.call.mock.calls).toContainEqual(['resources.present', { lease: 'verified-contact-lease', action: 'save' }, ...extra]);
  expect(f.call.mock.calls).toContainEqual(['resources.present', { lease: 'verified-contact-lease', action: 'share' }, ...extra]);
  expect(f.guiFactory).not.toHaveBeenCalled();
  expect(f.call.mock.calls.every(([name]) => name === 'resources.present')).toBe(true);
});
test('contact Markdown supports inline raster data but cannot read relative/Host images, follow paths, or execute HTML', async () => {
  const f = fixture({ kind: 'text', lease: 'contact-markdown', text: '# self contained' });
  const node = f.mountContact(contactFile()), text = f.nodes(node).find(value => value.type === 'TextView')!;
  const image = text.props.renderImage as (input: { src: string }) => Node;
  expect(image({ src: 'data:image/png;base64,YQ==' })).toMatchObject({ type: 'Image', props: { src: 'data:image/png;base64,YQ==' } });
  for (const src of ['relative.png', '/work/secret.png', 'http://localhost:3000/image.png', 'https://host.invalid/api/fs/serve/work/a.png', 'data:image/svg+xml;base64,YQ==', 'javascript:alert(1)']) expect(image({ src }).type).toBe('Text');
  const link = text.props.onLinkPress as (event: { url: string }) => void;
  for (const url of ['./other.md', '/work/note.md', 'http://localhost:3000/', 'https://host.invalid/api/fs/serve/work/a.html', 'javascript:alert(1)']) link({ url });
  const html = fixture({ kind: 'text', lease: 'contact-html', text: '<script>unsafe()</script>' });
  const htmlNode = html.mountContact(contactFile('page.html', 'text/html'));
  expect(html.nodes(htmlNode).some(value => ['resource-html-preview', 'resource-gui-preview'].includes(String(value.props.testID)))).toBe(false);
  expect(html.nodes(htmlNode).find(value => value.type === 'Editor')?.props.value).toBe('<script>unsafe()</script>');
  await flush(); expect(f.call).not.toHaveBeenCalled(); expect(html.call).not.toHaveBeenCalled();
});
test('image retirement waits for the actual fullscreen dismissal before releasing its original lease', async () => {
  const f = fixture({ kind: 'image', lease: 'held-original', size: 100, thumbnail: 'data:image/png;base64,YQ==' });
  const node = f.mountContact(contactFile('photo.png', 'image/png'));
  const preview = f.nodes(node).find(value => value.type === 'NativeContentImage')!;
  let closed!: () => void;
  const dismissal = new Promise<void>(resolve => { closed = resolve; });
  (preview.props.retirementOwner as (owner: { close: () => Promise<void> }) => void)({ close: () => dismissal });
  f.cleanups.forEach(fn => fn()); await flush();
  expect(f.call.mock.calls).not.toContainEqual(['resources.release', { lease: 'held-original' }]);
  closed(); await flush();
  expect(f.call.mock.calls).toContainEqual(['resources.release', { lease: 'held-original' }]);
});
test('contact lifecycle cancels read IDs, releases late leases, and rejects old Host callbacks before effects', async () => {
  const f = fixture(), node = f.mountContact(contactFile()); f.refresh(node)();
  f.background(); f.effects.forEach(fn => fn());
  expect(f.call.mock.calls).toContainEqual(['resources.cancel', { requestId: 'fixture-read-id' }]);
  f.resolve({ kind: 'text', lease: 'contact-late', text: 'late' }); await flush();
  expect(f.call.mock.calls).toContainEqual(['resources.release', { lease: 'contact-late' }]);
  const switched = fixture({ kind: 'pdf', lease: 'old-host-contact', preview: 'quicklook' });
  const retained = switched.mountContact(contactFile('doc.pdf', 'application/pdf'));
  switched.scope(scope('A', '2'));
  button(switched, retained, 'sessions.sidebar.session.menu.share')(); switched.refresh(retained)(); await flush();
  expect(switched.call).not.toHaveBeenCalled();
  switched.cleanups.forEach(fn => fn()); await flush();
  expect(switched.call.mock.calls).toContainEqual(['resources.close', { lease: 'old-host-contact' }]);
  expect(switched.call.mock.calls).toContainEqual(['resources.release', { lease: 'old-host-contact' }]);
});
test('contact failed refresh retains the previous lease; replacement closes and releases it', async () => {
  const f = fixture({ kind: 'pdf', lease: 'retained', preview: 'quicklook' }), node = f.mountContact(contactFile('doc.pdf', 'application/pdf'));
  f.refresh(node)(); f.reject(new Error('read failed')); await flush();
  button(f, node, 'sessions.sidebar.session.menu.share')(); await flush();
  expect(f.call.mock.calls).toContainEqual(['resources.present', { lease: 'retained', action: 'share' }]);
  expect(f.call.mock.calls.filter(([name]) => name === 'resources.release')).toEqual([]);
  f.refresh(node)(); f.resolve({ kind: 'pdf', lease: 'replacement', preview: 'quicklook' }); await flush();
  expect(f.call.mock.calls).toContainEqual(['resources.close', { lease: 'retained' }]);
  expect(f.call.mock.calls).toContainEqual(['resources.release', { lease: 'retained' }]);
  f.cleanups.forEach(fn => fn()); await flush();
  expect(f.call.mock.calls).toContainEqual(['resources.release', { lease: 'replacement' }]);
});
test('inactive, mismatched and missing contact receipt cannot read or present; same-source hide closes without releasing', async () => {
  const hidden = fixture(), node = hidden.mountContact(contactFile('doc.pdf', 'application/pdf'));
  hidden.effects.forEach(fn => fn()); hidden.resolve({ kind: 'pdf', lease: 'hidden', preview: 'quicklook' }); await flush();
  hidden.background(); hidden.effects.forEach(fn => fn()); await flush();
  expect(hidden.call.mock.calls).toContainEqual(['resources.close', { lease: 'hidden' }]);
  expect(hidden.call.mock.calls.some(([name]) => name === 'resources.release')).toBe(false);
  button(hidden, node, 'sessions.sidebar.session.menu.share')(); await flush();
  expect(hidden.call.mock.calls.some(([name]) => name === 'resources.present')).toBe(false);
  for (const props of [{ active: false }, { active: undefined }, { expectedHost: undefined }, { expectedHost: null }, { expectedHost: scope('B', '2') }]) {
    const f = fixture(), next = f.mountContact(contactFile(), props);
    const refresh = f.nodes(next).find(value => value.type === 'Button' && JSON.stringify(value.children).includes('mobile.files.refreshAria'));
    if (refresh) (refresh.props.onPress as () => void)();
    else expect(f.nodes(next).some(value => value.type === 'If' && value.props.when === true)).toBe(true);
    f.effects.forEach(fn => fn()); await flush();
    expect(f.call).not.toHaveBeenCalled(); expect(f.guiFactory).not.toHaveBeenCalled();
  }
});
test('contact source identity change fences pending adoption and old lease actions even before effects', async () => {
  const file = contactFile(), f = fixture(), node = f.mountContact(file);
  f.refresh(node)(); file.attachmentID = 'replacement-attachment';
  f.resolve({ kind: 'pdf', lease: 'late-descriptor', preview: 'quicklook' }); await flush();
  expect(f.call.mock.calls).toContainEqual(['resources.release', { lease: 'late-descriptor' }]);
  const retainedFile = contactFile(), retained = fixture({ kind: 'pdf', lease: 'old-descriptor', preview: 'quicklook' });
  const retainedNode = retained.mountContact(retainedFile); retainedFile.sha256 = 'b'.repeat(64);
  button(retained, retainedNode, 'sessions.sidebar.session.menu.share')(); await flush();
  expect(retained.call).not.toHaveBeenCalled();
});

test('production SVG passes only the original lease and scope to the dedicated WK image mode and keeps exact save/share', async () => {
  for (const contact of [false, true]) {
    const f = fixture({ kind: 'svg', lease: 'original-svg', preview: 'svg-image', size: 6 });
    const node = contact ? f.mountContact(contactFile('drawing.svg', 'image/svg+xml')) : f.mount({ path: '/fixture/drawing.svg' });
    expect(f.nodes(node).find(value => value.props.testID === 'resource-svg-image')?.props.config).toEqual({ lease: 'original-svg', expectedHost: scope(), active: true });
    expect(f.nodes(node).some(value => value.type === 'TextView' || value.type === 'WebView')).toBe(false);
    const preview = f.nodes(node).find(value => value.props.testID === 'resource-svg-preview')!;
    (preview.props.onPress as () => void)(); await flush();
    button(f, node, 'sessions.scheduledTasks.editor.actions.save')(); await flush();
    button(f, node, 'sessions.sidebar.session.menu.share')(); await flush();
    for (const action of ['preview', 'save', 'share']) expect(f.call.mock.calls).toContainEqual(['resources.present', { lease: 'original-svg', action }]);
    expect(f.call.mock.calls.every(([name]) => name === 'resources.present')).toBe(true);
  }
});

test('production file watcher binds constructor scope; late stat cannot launch a read after background, lease switch or dispose', async () => {
  for (const retire of ['background', 'lease', 'dispose']) {
    const f = fixture({ kind: 'text', lease: 'original', text: 'body', stat: { size: 100, mtimeMs: 1, isBinary: false } });
    f.mount({ path: '/fixture/a.svg', guiPreview: false }); f.effects.forEach(fn => fn());
    f.resolve({ kind: 'text', lease: 'downloaded', text: 'body', stat: { size: 100, mtimeMs: 1, isBinary: false } }); await flush();
    let resolve!: (value: unknown) => void;
    f.request.mockReturnValueOnce(new Promise(yes => { resolve = yes; }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.bind).toHaveBeenCalledWith(scope());
    expect(f.request).toHaveBeenCalledWith('/api/fs/stat?path=%2Ffixture%2Fa.svg');
    if (retire === 'background') f.background(); else if (retire === 'lease') f.scope(scope('A', '2')); else f.cleanups.forEach(fn => fn());
    resolve({ isFile: true, size: 101, mtimeMs: 2, isBinary: false }); await flush();
    expect(f.call.mock.calls.filter(([name]) => name === 'resources.read')).toHaveLength(1);
    f.cleanups.forEach(fn => fn()); await vi.advanceTimersByTimeAsync(10_000);
    expect(f.request).toHaveBeenCalledTimes(1);
  }
});

test('production hidden/contact/bitmap previews have no stat timer; read callbacks remain rejected after disposal', async () => {
  for (const kind of ['contact', 'bitmap', 'hidden']) {
    const f = fixture({ kind: 'text', lease: 'retained', text: 'body' });
    if (kind === 'contact') f.mountContact(contactFile());
    else f.mount({ path: kind === 'bitmap' ? '/fixture/image.png' : '/fixture/file.txt', guiPreview: false, active: kind !== 'hidden' });
    f.effects.forEach(fn => fn()); await vi.advanceTimersByTimeAsync(20_000); expect(f.request).not.toHaveBeenCalled();
    f.cleanups.forEach(fn => fn());
  }
  const f = fixture(), node = f.mount({ guiPreview: false }); f.refresh(node)();
  f.cleanups.forEach(fn => fn()); f.resolve({ kind: 'text', lease: 'after-dispose', text: 'late' }); await flush();
  expect(f.call.mock.calls).toContainEqual(['resources.release', { lease: 'after-dispose' }]);
  f.refresh(node)(); await flush(); expect(f.call.mock.calls.filter(([name]) => name === 'resources.read')).toHaveLength(1);
});

test.each(['save', 'share', 'preview'])('pending stat cannot interrupt production system %s presentation', async action => {
  const f = fixture({ kind: 'pdf', lease: 'seed', preview: 'quicklook' });
  const node = f.mount({ path: '/fixture/document.pdf', guiPreview: false });
  f.effects.forEach(fn => fn());
  f.resolve({ kind: 'pdf', lease: 'original', preview: 'quicklook', stat: { size: 100, mtimeMs: 1, isBinary: false } }); await flush();
  let statDone!: (value: unknown) => void, presentationDone!: (value: unknown) => void;
  f.request.mockReturnValueOnce(new Promise(yes => { statDone = yes; }));
  await vi.advanceTimersByTimeAsync(2_000);
  f.presentUntil(new Promise(yes => { presentationDone = yes; }));
  const trigger = action === 'save' ? button(f, node, 'sessions.scheduledTasks.editor.actions.save')
    : action === 'share' ? button(f, node, 'sessions.sidebar.session.menu.share')
    : f.nodes(node).find(value => value.props.testID === 'resource-media-preview')!.props.onPress as () => void;
  // This constructor-only fixture retains the original tree, whose callbacks read
  // current production signals even though JSX itself is not rerendered here.
  trigger(); await flush();
  expect(f.call.mock.calls).toContainEqual(['resources.present', { lease: 'original', action }]);
  const before = f.call.mock.calls.length;
  statDone({ isFile: true, size: 101, mtimeMs: 2, isBinary: false }); await flush();
  f.refresh(node)(); await flush();
  expect(f.call.mock.calls.slice(before)).toEqual([]);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(f.call.mock.calls.slice(before)).toEqual([]);
  presentationDone(true); await flush();
  f.request.mockResolvedValue({ isFile: true, size: 101, mtimeMs: 2, isBinary: false });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(f.call.mock.calls.slice(before).filter(([name]) => name === 'resources.read')).toHaveLength(1);
  expect(f.call.mock.calls.slice(before).some(([name]) => ['resources.close', 'resources.release'].includes(name))).toBe(false);
  f.resolve({ kind: 'pdf', lease: 'replacement', preview: 'quicklook', stat: { size: 101, mtimeMs: 2, isBinary: false } }); await flush();
  expect(f.call.mock.calls).toContainEqual(['resources.close', { lease: 'original' }]);
  expect(f.call.mock.calls).toContainEqual(['resources.release', { lease: 'original' }]);
  f.cleanups.forEach(fn => fn());
});

function reactiveResourceFixture(whitelist: readonly string[] = ['eficy']) {
  let observing: (() => void) | undefined;
  const makeSignal = <T>(initial: T) => {
    let value = initial;
    const listeners = new Set<() => void>();
    const read = () => { if (observing) listeners.add(observing); return value; };
    return Object.assign(read, {
      set(next: T) {
        if (Object.is(value, next)) return;
        value = next;
        for (const run of [...listeners]) run();
      },
    });
  };
  const activeCleanups: Array<Array<() => void>> = [];
  const rootCleanups: Array<() => void> = [];
  const effect = (fn: () => void) => {
    let alive = true, stops: Array<() => void> = [];
    const run = () => {
      if (!alive) return;
      for (const stop of stops.splice(0).reverse()) stop();
      const previous = observing;
      observing = run;
      activeCleanups.push(stops);
      try { fn(); } finally { activeCleanups.pop(); observing = previous; }
    };
    run();
    const dispose = () => { alive = false; for (const stop of stops.splice(0).reverse()) stop(); };
    (activeCleanups.at(-1) ?? rootCleanups).push(dispose);
  };
  const cleanup = (fn: () => void) => { (activeCleanups.at(-1) ?? rootCleanups).push(fn); };
  const untracked = <T>(fn: () => T): T => { const previous = observing; observing = undefined; try { return fn(); } finally { observing = previous; } };

  const receipt = makeSignal<scopeModule.RuntimeScope | null>(scope('A', '1'));
  const connection = makeSignal<{ id: string; url: string; authorizationID?: string } | null>({ id: 'A', url: 'https://fixture.invalid', authorizationID: 'auth-1' });
  const generation = makeSignal(1);
  const appLifecycle = makeSignal<'active' | 'inactive' | 'background'>('active');
  const appearanceCurrent = makeSignal<{ sourceHost: { hostID: string; url: string; generation: number } } | null>({
    sourceHost: { hostID: 'A', url: 'https://fixture.invalid', generation: 1 },
  });
  const appearanceError = makeSignal('');
  const eventListeners = new Map<string, Set<(value: unknown) => void>>();
  let serial = 0;

  const guiCaptures: Array<{ expectedHost: scopeModule.RuntimeScope; appearanceScope: { hostID: string; generation: number; url: string }; close: ReturnType<typeof vi.fn>; finish: (result: { closed: true; matched: boolean }) => void; reject: (error: Error) => void }> = [];
  const call = vi.fn(async (name: string): Promise<unknown> => {
    if (name === 'resources.read') return { kind: 'text', lease: `read-${++serial}`, text: 'source body', size: 11 };
    return true;
  });
  const guiFactory = vi.fn<typeof bindNativeGuiPluginPreview>(input => {
    if (!input.appearance?.sourceHost
      || input.appearance.sourceHost.hostID !== input.appearanceScope.hostID
      || input.appearance.sourceHost.url !== input.appearanceScope.url
      || input.appearance.sourceHost.generation !== input.appearanceScope.generation) {
      throw new Error('GUI_APPEARANCE_UNAVAILABLE');
    }
    let finish!: (result: { closed: true; matched: boolean }) => void;
    let reject!: (error: Error) => void;
    const waiting = new Promise<{ closed: true; matched: boolean }>((yes, no) => { finish = yes; reject = no; });
    const close = vi.fn(async () => {});
    guiCaptures.push({ expectedHost: input.expectedHost, appearanceScope: input.appearanceScope, close, finish, reject });
    return { present: () => waiting, close };
  });

  const model = {
    ...resourcesModel,
    resourcePath: (value: string) => value, resourceName: (value: string) => value.split('/').pop()!, resourceWithin: () => true,
    resourceFence: (getEpoch: () => number) => { let turn = 0; return { cancel: () => { turn++; }, begin: () => { const token = ++turn, at = getEpoch(); return () => token === turn && at === getEpoch(); } }; },
  };
  const sourceCode = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'resources.tsx'), 'utf8');
  const lazy: ts.TransformerFactory<ts.SourceFile> = ctx => file => {
    const f = ctx.factory;
    const visit = (node: ts.Node): ts.Node => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'h') {
        const [type, props, ...children] = node.arguments.map(arg => ts.visitNode(arg, visit) as ts.Expression);
        const tag = ts.isIdentifier(type) ? type.text : '';
        const nextProps = props && ts.isObjectLiteralExpression(props) ? f.createObjectLiteralExpression(props.properties.map(prop =>
          ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && (tag === 'If' && prop.name.text === 'when' || tag === 'Each' && prop.name.text === 'of')
            ? f.createGetAccessorDeclaration(undefined, prop.name, [], undefined, f.createBlock([f.createReturnStatement(prop.initializer)])) : prop)) : props;
        const nextChildren = tag === 'If' ? children.map(child => ts.isArrowFunction(child) || ts.isFunctionExpression(child) ? child : f.createArrowFunction(undefined, undefined, [], undefined, undefined, child)) : children;
        return f.createCallExpression(node.expression, undefined, [type, ...(nextProps ? [nextProps] : []), ...nextChildren]);
      }
      return ts.visitEachChild(node, visit, ctx);
    };
    return ts.visitNode(file, visit) as ts.SourceFile;
  };
  const compiled = ts.transpileModule(sourceCode, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'Fragment' },
    transformers: { after: [lazy] },
  }).outputText;

  const exports: Record<string, (props: Record<string, unknown>) => Node> = {};
  const modules: Record<string, unknown> = {
    './mobile-press-motion': { mobilePressClass: () => '' },
    nsh: {
      signal: makeSignal, computed: (fn: () => unknown) => fn, cleanup, effect, untracked,
      lifecycle: appLifecycle, reduceMotion: () => false, colorScheme: () => 'dark', locale: () => 'zh-CN', token: () => '#888888',
      host: { on: (name: string, fn: (value: unknown) => void) => {
        const set = eventListeners.get(name) ?? new Set();
        set.add(fn); eventListeners.set(name, set);
        return () => { set.delete(fn); };
      } },
      platform: { os: 'ios' }, safeArea: () => ({ top: 0, bottom: 0, left: 0, right: 0 }), windowSize: () => ({ width: 390, height: 844 }),
      View: 'View', Text: 'Text', Button: 'Button', Scroll: 'Scroll', Image: 'Image', Canvas: 'Canvas', List: 'List', Clipboard: { writeText: vi.fn() },
    },
    './kit': {
      createActive: (active: () => boolean = () => true, requireLifecycle = true) => {
        const alive = makeSignal(true);
        cleanup(() => alive.set(false));
        return () => Boolean(alive()) && active() && (!requireLifecycle || appLifecycle() === 'active');
      },
      createTimeout: () => {
        let handle: ReturnType<typeof setTimeout> | undefined;
        const clear = () => { if (handle !== undefined) { clearTimeout(handle); handle = undefined; } };
        cleanup(clear);
        return { clear, schedule: (fn: () => void, ms: number) => { clear(); handle = setTimeout(() => { handle = undefined; fn(); }, Math.max(0, ms)); }, active: () => handle !== undefined };
      },
      createStore: <T extends Record<string, unknown>>(initial: T) => {
        const entries = Object.fromEntries(Object.keys(initial).map(k => [k, makeSignal(initial[k])])) as Record<string, ReturnType<typeof makeSignal>>;
        const set = (keyOrPartial: string | Partial<T> | ((p: T) => Partial<T>), val?: unknown) => {
          if (typeof keyOrPartial === 'string') {
            const sig = entries[keyOrPartial]; if (!sig) return;
            sig.set(typeof val === 'function' ? (val as (p: unknown) => unknown)(sig()) : val); return;
          }
          const patch = typeof keyOrPartial === 'function' ? keyOrPartial(Object.fromEntries(Object.keys(entries).map(k => [k, entries[k]()])) as T) : keyOrPartial;
          for (const [k, v] of Object.entries(patch ?? {})) entries[k]?.set(v);
        };
        return [entries, Object.assign(set, { peek: () => Object.fromEntries(Object.keys(entries).map(k => [k, entries[k]()])), reset: (next?: Partial<T>) => set({ ...initial, ...next }) })];
      },
    },
    'nsh/base': { Button: 'Button', Editor: 'Editor', Input: 'Input', TextView: 'TextView' },
    '../ui/src/lib/formatFileSize': { formatFileSize: (size: number) => `${size} B` },
    '../ui/src/lib/markdown/frontmatter': { stripLeadingFrontmatter: (value: string) => value },
    './message-text': { NativeMessageText: 'TextView' },
    './transcript-body-markdown': { nativeMarkdownTableStyles: () => ({}) },
    './global-speech': { bindGlobalSpeechSurface: () => null, getGlobalSpeech: () => ({ visible: () => false, registerFollowResume: () => () => {} }) },
    './speech': { createNativeSpeech: () => null, createNativeSpeechFollow: () => null, NativeSpeechAction: 'NativeSpeechAction', NativeSpeechFollowButton: 'NativeSpeechFollowButton' },
    './error-notice': { NativeToast: 'NativeToast' },
    './attachment-card': { NativeAttachmentCard: 'NativeAttachmentCard' },
    './attachment-presentation': { nativeMarkdownLink: () => null },
    './file-type-icon': { NativeFileTypeIcon: 'NativeFileTypeIcon' },
    './file-preview-unavailable': { NativeFilePreviewUnavailable: 'NativeFilePreviewUnavailable', fileNonPreviewableArtworkSource: () => 'data:image/svg+xml,' },
    './navigation-actions': { navigationIconActionClass: () => '' },
    './subview-navigation': { hasUIKitNavigation: () => false, SubviewNavigation: 'SubviewNavigation' },
    './runtime': { native: call, bindRequest: () => vi.fn(async () => ({ isFile: true, size: 11, mtimeMs: 1, isBinary: false })) },
    './state': { app: { runtimeScope: receipt, connection }, epoch: generation },
    './runtime-scope': scopeModule, './resources-request': { bindResourceRead, bindContactAttachmentRead, bindResourceStat }, './resources-model': model,
    './resources-watcher': { createResourceWatcher },
    './resource-svg': { ResourceSVGImage: 'NativeSVGImage' },
    './resource-raster-presentation': { ResourceRasterPresentation: 'NativeRasterImage' },
    './direct-resource-preview': { DirectResourcePreview: 'DirectResourcePreview' },
    './native-image-preview': { NativeContentImage: 'NativeContentImage' },
    './native-media-save-core': mediaSave,
    './native-media-save': { createNativeMediaSaver: () => async () => 'saved' },
    './Icon': { Icon: 'Icon' },
    './resource-html-viewer': { ResourceHtmlViewer: 'HTMLViewer' },
    './resource-html-native': { ResourceHTMLView: 'HTMLNative', ResourceHTMLPresentationAnchor: 'HTMLPresentationAnchor' },
    './wide-layout': { paneSize: () => ({ width: 390, height: 844 }) },
    './i18n': { t: (key: string) => key, language: () => 'system' },
    './appearance': { nativeChatTextStyle: () => ({}), nativeCodeTextViewStyles: () => ({}), nativeAppearance: { current: appearanceCurrent, error: appearanceError } },
    './resources-gui': { createResourceGuiFile }, './gui-plugin-native-context-factory': { bindNativeGuiPluginPreview: guiFactory },
    './gui-apps-sheet': { GuiPreviewContent: 'GuiPreviewContent', GuiAppsLoading: 'GuiAppsLoading' },
    './gui-file-hints': {
      primeGuiFileWhitelist: () => {},
      guiFileWhitelisted: (_host: string, name: string) => whitelist.some(ext => name.toLowerCase().endsWith('.' + ext)),
      removeGuiFileFromWhitelist: () => {},
    },
    './resource-web-preview': { bindResourceWebPreview, resourceWebPreviewIntent },
    './model': { id: () => `id-${++serial}`, record: (value: unknown) => value },
  };
  const render = (type: string | ((props: Record<string, unknown>) => Node), props: Record<string, unknown> | null, ...children: unknown[]): Node =>
    ({ type: type as string, props: props ?? {}, children });
  runInNewContext(compiled, { exports, require: (name: string) => { if (!(name in modules)) throw new Error(`Unexpected import ${name}`); return modules[name]; },
    h: render, If: 'If', Each: 'Each', Fragment: 'Fragment', setTimeout, clearTimeout });

  const eachCache = new WeakMap<object, Map<unknown, { node: unknown; stops: Array<() => void> }>>();
  const components = new WeakMap<object, unknown>();
  function renderTree(root: unknown): Node[] {
    const out: Node[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === 'function') { walk(value()); return; }
      if (Array.isArray(value)) { value.forEach(walk); return; }
      if (!value || typeof value !== 'object' || !('type' in value)) return;
      const node = value as Node;
      if (typeof node.type === 'function') {
        if (!components.has(node)) {
          const props = Object.defineProperties({}, Object.getOwnPropertyDescriptors(node.props)) as Record<string, unknown>;
          if (node.children.length) props.children = node.children.length === 1 ? node.children[0] : node.children;
          components.set(node, (node.type as (props: Record<string, unknown>) => unknown)(props));
        }
        walk(components.get(node));
        return;
      }
      if (node.type === 'If') {
        if (node.props.when) node.children.forEach(walk);
        else walk(node.props.else);
        return;
      }
      if (node.type === 'Each') {
        const items = node.props.of as unknown[];
        const keyFn = node.props.key as ((item: unknown) => unknown) | undefined;
        let cache = eachCache.get(node);
        if (!cache) { cache = new Map(); eachCache.set(node, cache); }
        const keep = new Set<unknown>();
        for (const item of items) {
          const key = keyFn ? keyFn(item) : item;
          keep.add(key);
          if (!cache.has(key)) {
            const stops: Array<() => void> = [];
            activeCleanups.push(stops);
            let childNode: unknown;
            try { childNode = (node.children[0] as (accessor: () => unknown) => unknown)(() => item); }
            finally { activeCleanups.pop(); }
            cache.set(key, { node: childNode, stops });
          }
          walk(cache.get(key)!.node);
        }
        for (const [key, entry] of [...cache.entries()]) {
          if (!keep.has(key)) {
            cache.delete(key);
            for (const stop of entry.stops.splice(0).reverse()) stop();
          }
        }
        return;
      }
      out.push(node);
      node.children.forEach(walk);
    };
    walk(root);
    return out;
  }

  return {
    exports, renderTree, receipt, connection, generation, appLifecycle, appearanceCurrent, appearanceError, guiFactory, guiCaptures, call, eventListeners,
    dispose() { for (const stop of rootCleanups.splice(0).reverse()) stop(); },
  };
}

test('iOS binary sheet waits for its own presenter before starting a long download', async () => {
  const f = fixture({ kind: 'binary', lease: 'apk', preview: 'unsupported', size: 400 });
  const root = f.mount({ path: '/fixture/build.apk', sheetClose: vi.fn() });
  const save = button(f, root, 'filesView.binary.downloadFile');
  save();
  expect(f.call).not.toHaveBeenCalled();
  const anchor = f.nodes(root).filter(node => node.type === 'If').flatMap(node => node.children)
    .filter(child => typeof child === 'function').map(mount => mount()).find(node => node?.type === 'HTMLPresentationAnchor');
  (anchor.props.onReady as (event: unknown) => void)(anchor.props.config);
  save(); await flush();
  expect(f.call.mock.calls).toContainEqual(['resources.present', { lease: 'apk', action: 'save', presentationOwner: 'fixture-read-id' }, { timeout: 0 }]);
});

test('binary save tracks only its own lease, clears on cancel and allows retry', async () => {
  const f = reactiveResourceFixture();
  let finish!: (value: { completed: boolean }) => void;
  f.call.mockImplementation(async name => {
    if (name === 'resources.read') return { kind: 'binary', lease: 'apk', size: 400, preview: 'unsupported' };
    if (name === 'resources.present') return new Promise(resolve => { finish = resolve; });
    return true;
  });
  try {
    const root = f.exports.ResourcePreview({ directory: '/fixture', path: '/fixture/build.apk', expectedHost: scope() });
    f.renderTree(root); await flush();
    const tree = () => f.renderTree(root);
    expect(tree().some(n => n.props.testID === 'resource-preview-unavailable-artwork')).toBe(true);
    expect(tree().some(n => n.props.accessibilityLabel === 'sessions.sidebar.session.menu.share')).toBe(false);
    const press = () => (tree().find(n => n.props.testID === 'resource-save')!.props.onPress as () => void)();
    press();
    const listeners = f.eventListeners.get('resources.progress')!;
    expect(listeners.size).toBe(1);
    const progress = (lease: string, received = 160) => listeners.forEach(fn => fn({ lease, received, total: 400 }));
    const draw = tree().find(n => n.type === 'Canvas')!.props.draw as (context: unknown) => void;
    const sweep = () => {
      const arcs: number[] = [];
      draw({ beginPath() {}, stroke() {}, arc(_x: number, _y: number, _r: number, start: number, end: number) { arcs.push(end - start); } });
      return arcs;
    };
    progress('other');
    expect(tree().some(n => n.children.includes('40%'))).toBe(false);
    expect(sweep()).toEqual([2 * Math.PI, Math.PI / 2]);
    progress('apk', 0);
    expect(sweep()).toEqual([2 * Math.PI]);
    progress('apk');
    expect(tree().some(n => n.children.includes('40%'))).toBe(true);
    progress('apk', 200);
    expect(sweep()).toEqual([2 * Math.PI, Math.PI]);
    progress('apk', 400);
    expect(sweep()).toEqual([2 * Math.PI, 2 * Math.PI]);
    finish({ completed: false }); await flush();
    expect(listeners.size).toBe(0);
    expect(tree().some(n => n.props.testID === 'resource-binary-progress')).toBe(false);
    press();
    finish({ completed: true }); await flush();
    expect(tree().some(n => n.props.accessibilityLabel === 'filesView.editor.saved')).toBe(true);
    expect(listeners.size).toBe(0);
    press();
    expect(listeners.size).toBe(1);
    f.appLifecycle.set('background');
    expect(listeners.size).toBe(0);
    finish({ completed: false }); await flush();
  } finally { f.dispose(); }
});

test('resumableHost GUI resource sheet survives background suspension and waits for appearance rebind before reopening preview', async () => {
  const f = reactiveResourceFixture(['eficy']);
  const sheetClose = vi.fn();
  const root = f.exports.ResourcePreview({
    directory: '/fixture', path: '/fixture/report.eficy', expectedHost: scope('A', '1'), resumableHost: true, sheetClose,
  });
  try {
    let tree = f.renderTree(root);
    await flush();
    expect(f.guiFactory).toHaveBeenCalledTimes(1);
    expect(f.guiCaptures[0].expectedHost).toEqual(scope('A', '1'));
    expect(f.guiCaptures[0].appearanceScope.generation).toBe(1);

    // Enter background: native retires lease and JS bumps epoch.
    f.appLifecycle.set('background');
    f.generation.set(2);
    f.receipt.set(null);
    await flush();
    tree = f.renderTree(root);
    expect(f.guiCaptures[0].close).toHaveBeenCalled();
    expect(sheetClose).not.toHaveBeenCalled();
    // Shows suspended loading sheet, never "File preview is unavailable in this runtime."
    expect(JSON.stringify(tree)).not.toContain('mobile.files.error.readUnavailable');
    expect(tree.some(node => node.type === 'GuiAppsLoading')).toBe(true);

    // Return to foreground on the same Host with a fresh lease while NativeAppearanceSync is still rebinding generation 1 -> 2.
    f.receipt.set(scope('A', '2'));
    f.appLifecycle.set('active');
    // Even before the microtask mounts the new owner, no unavailable flash appears.
    expect(JSON.stringify(f.renderTree(root))).not.toContain('mobile.files.error.readUnavailable');
    await flush();
    tree = f.renderTree(root);
    expect(JSON.stringify(tree)).not.toContain('mobile.files.error.readUnavailable');
    expect(tree.some(node => node.type === 'GuiAppsLoading')).toBe(true);
    // Waits for appearance rebind instead of throwing GUI_APPEARANCE_UNAVAILABLE.
    expect(f.guiFactory).toHaveBeenCalledTimes(1);

    // NativeAppearanceSync finishes rebind for generation 2 -> GUI preview reopens automatically with lease 2.
    f.appearanceCurrent.set({ sourceHost: { hostID: 'A', url: 'https://fixture.invalid', generation: 2 } });
    await flush();
    expect(f.guiFactory).toHaveBeenCalledTimes(2);
    expect(f.guiCaptures[1].expectedHost).toEqual(scope('A', '2'));
    expect(f.guiCaptures[1].appearanceScope.generation).toBe(2);

    // Same-lease inactive -> active (e.g., iOS Control Center without didEnterBackground) bumps epoch and still reopens cleanly.
    f.appLifecycle.set('inactive');
    f.generation.set(3);
    f.receipt.set(null);
    await flush();
    f.renderTree(root);
    f.receipt.set(scope('A', '2'));
    f.appLifecycle.set('active');
    await flush();
    f.renderTree(root);
    f.appearanceCurrent.set({ sourceHost: { hostID: 'A', url: 'https://fixture.invalid', generation: 3 } });
    await flush();
    expect(f.guiFactory).toHaveBeenCalledTimes(3);
    expect(f.guiCaptures[2].expectedHost).toEqual(scope('A', '2'));
    expect(f.guiCaptures[2].appearanceScope.generation).toBe(3);

    // Switching to another Host or changing authorizationID must NOT resume on the new Host.
    f.connection.set({ id: 'B', url: 'https://b.invalid', authorizationID: 'auth-2' });
    f.generation.set(4);
    f.receipt.set(scope('B', '4'));
    f.appearanceCurrent.set({ sourceHost: { hostID: 'B', url: 'https://b.invalid', generation: 4 } });
    await flush();
    tree = f.renderTree(root);
    expect(f.guiFactory).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(tree)).toContain('mobile.files.error.readUnavailable');
  } finally {
    f.dispose();
  }
});

test('non-resumable inherited receipt still fails closed on lease rotation while appearance rebind failure falls back cleanly', async () => {
  const strict = reactiveResourceFixture(['eficy']);
  const strictRoot = strict.exports.ResourcePreview({
    directory: '/fixture', path: '/fixture/report.eficy', expectedHost: scope('A', '1'), sheetClose: vi.fn(),
  });
  try {
    strict.renderTree(strictRoot);
    await flush();
    strict.appLifecycle.set('background');
    strict.generation.set(2);
    strict.receipt.set(null);
    await flush();
    strict.receipt.set(scope('A', '2'));
    strict.appLifecycle.set('active');
    strict.appearanceCurrent.set({ sourceHost: { hostID: 'A', url: 'https://fixture.invalid', generation: 2 } });
    await flush();
    const strictTree = strict.renderTree(strictRoot);
    expect(strict.guiFactory).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(strictTree)).toContain('mobile.files.error.readUnavailable');
  } finally {
    strict.dispose();
  }

  const failedRebind = reactiveResourceFixture(['eficy']);
  const root = failedRebind.exports.ResourcePreview({
    directory: '/fixture', path: '/fixture/report.eficy', expectedHost: scope('A', '1'), resumableHost: true, sheetClose: vi.fn(),
  });
  try {
    failedRebind.renderTree(root);
    await flush();
    failedRebind.appLifecycle.set('background');
    failedRebind.generation.set(2);
    failedRebind.receipt.set(null);
    await flush();
    failedRebind.renderTree(root);
    failedRebind.receipt.set(scope('A', '2'));
    failedRebind.appLifecycle.set('active');
    await flush();
    failedRebind.renderTree(root);
    expect(failedRebind.guiFactory).toHaveBeenCalledTimes(1);
    // If appearance restore fails, do not stay stuck in loading forever: attempt GUI open and fall back to source.
    failedRebind.appearanceError.set('Native appearance restore failed');
    await flush();
    expect(failedRebind.guiFactory).toHaveBeenCalledTimes(2);
    const tree = failedRebind.renderTree(root);
    expect(tree.some(node => node.type === 'GuiAppsLoading')).toBe(false);
    expect(tree.some(node => node.type === 'Editor')).toBe(true);
  } finally {
    failedRebind.dispose();
  }
});
