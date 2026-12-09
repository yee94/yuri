import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import * as presentation from './attachment-presentation';
import * as scopes from './runtime-scope';
import { bindContactAttachmentRead, bindResourceRead, scheduleResourceRead } from './resources-request';
import type { ChatTarget } from './model';

type Node = { type: string; props: Record<string, unknown>; children: unknown[] };
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function fixture(remote?: NonNullable<ChatTarget['remote']>, options?: { desktop?: boolean; compact?: boolean }) {
  const scope = { hostID: 'fixture-host', lease: 'fixture-authority' };
  const target: ChatTarget = { kind: 'session', id: 's', title: '', directory: '/work', remote };
  let active = true, file = { name: 'a.png', mime: 'image/png', uri: 'file:///work/a.png' };
  const effects: Array<() => void> = [], cleanup: Array<() => void> = [], reads: Array<(content: unknown) => void> = [];
  const native = vi.fn(async (name: string, _input: Record<string, unknown>) => name === 'resources.read'
    ? await new Promise(resolve => reads.push(resolve)) : true);
  const lazy: ts.TransformerFactory<ts.SourceFile> = context => file => {
    const visit: ts.Visitor = node => {
      const next = ts.visitEachChild(node, visit, context);
      if (!ts.isCallExpression(next) || !ts.isIdentifier(next.expression) || next.expression.text !== 'h') return next;
      const [type, props, ...children] = next.arguments;
      const getters = props && ts.isObjectLiteralExpression(props) ? ts.factory.updateObjectLiteralExpression(props, props.properties.map(property => ts.isPropertyAssignment(property)
        ? ts.factory.createGetAccessorDeclaration(undefined, property.name, [], undefined, ts.factory.createBlock([ts.factory.createReturnStatement(property.initializer)])) : property)) : props;
      return ts.factory.updateCallExpression(next, next.expression, next.typeArguments, [type, getters, ...children]);
    };
    return ts.visitNode(file, visit) as ts.SourceFile;
  };
  const modules: Record<string, unknown> = {
    nsh: { View: 'View', Text: 'Text', Image: 'Image', platform: { desktop: options?.desktop === true }, computed: (fn: () => unknown) => fn, lifecycle: () => 'active', windowSize: () => ({ width: 390, height: 844 }),
      signal: (initial: unknown) => { let value = initial; return Object.assign(() => value, { set(next: unknown) { value = next; } }); },
      effect: (fn: () => void) => effects.push(fn), cleanup: (fn: () => void) => cleanup.push(fn), untracked: (fn: () => unknown) => fn() },
    './kit': {
      createActive: (active: () => boolean = () => true) => {
        let alive = true;
        cleanup.push(() => { alive = false; });
        return () => alive && active();
      },
      createStore: <T extends Record<string, unknown>>(initial: T) => {
        const values = { ...initial };
        const state = Object.fromEntries(Object.keys(initial).map(k => [k, () => values[k]])) as Record<string, () => unknown>;
        const set = (keyOrPartial: string | Partial<T> | ((p: T) => Partial<T>), val?: unknown) => {
          if (typeof keyOrPartial === 'string') { values[keyOrPartial as keyof T] = (typeof val === 'function' ? (val as (p: unknown) => unknown)(values[keyOrPartial]) : val) as T[keyof T]; return; }
          const patch = typeof keyOrPartial === 'function' ? keyOrPartial({ ...values }) : keyOrPartial;
          Object.assign(values, patch);
        };
        return [state, Object.assign(set, { peek: () => ({ ...values }), reset: (next?: Partial<T>) => Object.assign(values, initial, next) })];
      },
    },
    'nsh/base': { Button: 'Button' }, './Icon': { Icon: 'Icon' }, './file-type-icon': { NativeFileTypeIcon: 'FileTypeIcon' }, './attachment-presentation': presentation,
    './native-image-preview': { NativeContentImage: 'ContentImage' }, './native-media-save': { createNativeMediaSaver: () => async () => 'saved' }, './resource-raster-presentation': { ResourceRasterPresentation: 'Raster' }, './resource-svg': { ResourceSVGImage: 'SVG' },
    './resources-request': { bindContactAttachmentRead, bindResourceRead, scheduleResourceRead }, './runtime': { native }, './runtime-scope': scopes,
    './state': { app: { runtimeScope: () => scope, connection: () => ({ url: 'https://host.example' }) } },
    './model': { id: (() => { let id = 0; return () => `read-${++id}`; })() }, './i18n': { t: (key: string) => key },
  };
  const output = ts.transpileModule(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'attachment-card.tsx'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, jsxFactory: 'h' }, transformers: { after: [lazy] },
  }).outputText;
  const exports: { NativeAttachmentCard?: (props: object) => Node } = {};
  vm.runInNewContext(output, { exports, If: 'If', Each: 'Each', h: (type: string | ((props: object) => Node), props: Node['props'], ...children: unknown[]) => {
    if (typeof type === 'function') return type(props);
    if (type === 'Each') return { type: 'View', props: {}, children: (props.of as unknown[]).map(value => (children[0] as (read: () => unknown) => Node)(() => value)) };
    return { type, props, children };
  },
    require: (name: string) => { if (!(name in modules)) throw Error('Unexpected import: ' + name); return modules[name]; } });
  const open = vi.fn(), remove = vi.fn();
  const tree = exports.NativeAttachmentCard!({ get file() { return file; }, target, compact: options?.compact, current: () => active, onOpen: open, onRemove: remove, removeTestID: 'remove' });
  const nodes = (value: unknown): Node[] => {
    if (!value || typeof value !== 'object') return [];
    const node = value as Node;
    if (node.type === 'If') {
      const branch = node.props.when ? node.children[0] : (typeof node.props.else === 'function' ? (node.props.else as () => unknown)() : node.props.else);
      return nodes(branch);
    }
    return [node, ...node.children.flatMap(child => Array.isArray(child) ? child.flatMap(entry => nodes(entry)) : nodes(child))];
  };
  return { native, reads, open, sync: () => effects.forEach(fn => fn()), nodes: () => nodes(tree), image: () => nodes(tree).find(node => node.type === 'ContentImage')!,
    button: (id: string) => nodes(tree).find(node => node.type === 'Button' && node.props.testID === id),
    switchToRemote() { target.remote = { hubId: 'hub', hostId: 'remote', instanceId: 'instance' }; },
    replace(uri = 'file:///work/b.png') { file = { ...file, name: 'b.png', uri }; }, hide() { active = false; }, dispose: () => cleanup.forEach(fn => fn()) };
}

it('keeps the displayed bitmap and lease when the same attachment source is reprojected', async () => {
  const f = fixture(); f.sync(); await flush();
  f.reads[0]({ kind: 'image', lease: 'same', thumbnail: 'ready-thumbnail' }); await flush();
  f.replace('/work/a.png'); f.sync(); await flush();
  expect(f.image().props.src).toBe('ready-thumbnail');
  expect(f.reads).toHaveLength(1);
  expect(f.native.mock.calls.some(([name]) => name === 'resources.release')).toBe(false);
  f.dispose(); await flush();
});

it('retired source cannot adopt a late lease; the replacement owns its image and cleanup releases exactly the held lease', async () => {
  const f = fixture(); f.sync(); await flush();
  expect(f.native.mock.calls).toContainEqual(['resources.read', expect.objectContaining({ path: '/work/a.png' })]);
  f.replace(); f.sync();
  f.reads[0]({ kind: 'image', lease: 'old', thumbnail: 'old-thumbnail', width: 10, height: 20 }); await flush();
  expect(f.image().props.src).toBe('');
  expect(f.native.mock.calls).toContainEqual(['resources.release', { lease: 'old' }]);
  f.reads[1]({ kind: 'image', lease: 'new', thumbnail: 'new-thumbnail', width: 20, height: 10 }); await flush();
  expect(f.image().props.src).toBe('new-thumbnail');
  const renderer = f.image().props.renderImage as (fullscreen: boolean) => Node;
  expect(renderer(true).props.config).toMatchObject({ lease: 'new', active: true });
  f.hide(); f.sync(); await flush();
  expect(f.image().props.src).toBe('');
  expect(renderer(true).props.config).toMatchObject({ lease: 'new', active: false });
  expect(f.native.mock.calls.filter(([name, input]) => name === 'resources.release' && input.lease === 'new')).toHaveLength(1);
  f.dispose(); await flush();
});

it('a remote card with local authority available has zero native reads and cannot open the local file', async () => {
  const f = fixture({ hubId: 'hub', hostId: 'remote', instanceId: 'instance' });
  f.sync(); await flush();
  expect(f.image()).toBeUndefined();
  const file = f.button('attachment-file-open')!;
  expect(file.props.disabled).toBe(true);
  (file.props.onPress as () => void)();
  expect(f.open).not.toHaveBeenCalled();
  // Removal belongs to the caller-provided draft action, independent of resource authority.
  expect(f.button('remove')?.props.disabled).toBe(false);
  const pixel = 'data:image/png;base64,aW1hZ2U=';
  f.replace(pixel); f.sync(); await flush();
  expect(f.image().props.src).toBe(pixel);
  expect(f.image().props.renderImage).toBeUndefined();
  f.dispose(); await flush();
  expect(f.native).not.toHaveBeenCalled();
});

it('a local read cannot deliver a thumbnail after the same path becomes remote', async () => {
  const f = fixture(); f.sync(); await flush();
  expect(f.reads).toHaveLength(1);
  f.switchToRemote();
  f.reads[0]({ kind: 'image', lease: 'local-file', thumbnail: 'local-thumbnail', width: 10, height: 20 }); await flush();
  expect(f.image()).toBeUndefined();
  expect(f.native.mock.calls).toContainEqual(['resources.release', { lease: 'local-file' }]);
  f.sync(); await flush();
  expect(f.reads).toHaveLength(1);
  f.dispose(); await flush();
});

it('on desktop, renders raster and svg images directly from thumbnail without mobile-only native components and uses quiet image error copy', async () => {
  const f = fixture(undefined, { desktop: true }); f.sync(); await flush();
  f.reads[0]({ kind: 'image', lease: 'desk-png', thumbnail: 'data:image/png;base64,abc', width: 120, height: 80 }); await flush();
  expect(f.image().props.src).toBe('data:image/png;base64,abc');
  expect(f.image().props.renderImage).toBeUndefined();
  expect(f.image().props.renderImageInThumbnail).toBe(false);

  f.replace('file:///work/logo.svg'); f.sync(); await flush();
  f.reads[1]({ kind: 'svg', lease: 'desk-svg', thumbnail: 'data:image/svg+xml;base64,svg' }); await flush();
  expect(f.image().props.src).toBe('data:image/svg+xml;base64,svg');
  expect(f.image().props.renderImage).toBeUndefined();
  expect(f.image().props.renderImageInThumbnail).toBe(false);

  f.replace('file:///work/broken.png'); f.sync(); await flush();
  f.reads[2]({ kind: 'binary', lease: 'desk-bad' }); await flush();
  const rendered = JSON.stringify(f.nodes());
  expect(rendered).toContain('chat.fileAttachment.image.loadFailed');
  expect(rendered).not.toContain('mobile.files.error.readUnavailable');
  f.dispose(); await flush();
});

it('still previews local staged draft images when the target session is remote', async () => {
  const f = fixture({ hubId: 'hub', hostId: 'remote', instanceId: 'instance' }, { desktop: true, compact: true });
  f.native.mockImplementation(async (name: string) =>
    name === 'runtime.previewStagedAttachment' ? 'data:image/png;base64,staged' : true,
  );
  f.replace('local-attachment:11111111-1111-4111-8111-111111111111');
  f.sync();
  await flush();
  expect(f.native).toHaveBeenCalledWith('runtime.previewStagedAttachment', {
    uri: 'local-attachment:11111111-1111-4111-8111-111111111111',
    expectedHost: { hostID: 'fixture-host', lease: 'fixture-authority' },
  });
  expect(f.image().props.src).toBe('data:image/png;base64,staged');
  f.dispose();
  await flush();
});
