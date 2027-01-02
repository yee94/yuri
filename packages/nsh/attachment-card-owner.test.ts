import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import * as presentation from './attachment-presentation';
import * as desktopImageCache from './desktop-image-cache';
import * as scopes from './runtime-scope';
import { bindContactAttachmentRead, bindResourceRead, scheduleResourceRead } from './resources-request';
import type { ChatTarget } from './model';

type Node = { type: string; props: Record<string, unknown>; children: unknown[] };
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function fixture(remote?: NonNullable<ChatTarget['remote']>, options?: { desktop?: boolean; compact?: boolean; messageThumbnail?: boolean; maxWidth?: number; windowWidth?: number; preserveDesktopCache?: boolean; scope?: { hostID: string; lease: string } | null }) {
  if (!options?.preserveDesktopCache) desktopImageCache.clearDesktopImageCache();
  let scope: { hostID: string; lease: string } | null = options?.scope !== undefined ? options.scope : { hostID: 'fixture-host', lease: 'fixture-authority' };
  const target: ChatTarget = { kind: 'session', id: 's', title: '', directory: '/work', remote };
  let active = true, life: 'active' | 'inactive' | 'background' = 'active', file = { name: 'a.png', mime: 'image/png', uri: 'file:///work/a.png' };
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
    './file-preview-unavailable': { filePreviewUnavailableArtworkSource: () => 'data:image/svg+xml,placeholder' },
    nsh: { View: 'View', Text: 'Text', Image: 'Image', platform: { desktop: options?.desktop === true }, computed: (fn: () => unknown) => fn, lifecycle: () => life, windowSize: () => ({ width: options?.windowWidth ?? 390, height: 844 }),
      signal: (initial: unknown) => { let value = initial; return Object.assign(() => value, { set(next: unknown) { value = next; } }); },
      effect: (fn: () => void) => effects.push(fn), cleanup: (fn: () => void) => cleanup.push(fn), untracked: (fn: () => unknown) => fn() },
    './kit': {
      createActive: (check: () => boolean = () => true, requireLifecycle = true) => {
        let alive = true;
        cleanup.push(() => { alive = false; });
        return () => alive && (!requireLifecycle || life === 'active') && check();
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
    './resources-request': { bindContactAttachmentRead, bindResourceRead, scheduleResourceRead }, './desktop-image-cache': desktopImageCache, './runtime': { native }, './runtime-scope': scopes,
    './state': { app: { runtimeScope: () => scope, connection: () => ({ url: 'https://host.example' }) } },
    './wide-layout': { paneSize: () => ({ width: options?.windowWidth ?? 390 }) },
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
    require: (name: string) => {
      if (name === './appearance-colors') return { token: (key: string) => key };
      if (!(name in modules)) throw Error('Unexpected import: ' + name);
      return modules[name];
    } });
  const open = vi.fn(), remove = vi.fn();
  const tree = exports.NativeAttachmentCard!({ get file() { return file; }, target, compact: options?.compact, messageThumbnail: options?.messageThumbnail, maxWidth: options?.maxWidth, current: () => active, onOpen: open, onRemove: remove, removeTestID: 'remove' });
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
    replace(uri = 'file:///work/b.png') { file = { ...file, name: 'b.png', uri }; },
    hide() { active = false; },
    show() { active = true; },
    setLifecycle(next: 'active' | 'inactive' | 'background') { life = next; },
    setScope(next: { hostID: string; lease: string } | null) { scope = next; },
    dispose: () => cleanup.forEach(fn => fn()) };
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

it.each([true, false])('reads sibling-directory Markdown images on the remote instance only (desktop=%s)', async desktop => {
  const remote = { hubId: 'hub', hostId: 'peer', instanceId: 'instance', scopeGeneration: 'one' };
  const f = fixture(remote, { desktop });
  f.replace('../other-project/verification/preview.jpg');
  f.sync(); await flush();
  expect(f.image().props.showLoadingPlaceholder).toBe(true);
  expect(f.native.mock.calls).toContainEqual(['resources.read', expect.objectContaining({
    expectedHost: { hostID: 'fixture-host', lease: 'fixture-authority' },
    source: { kind: 'remoteFile', name: 'preview.jpg', path: '/other-project/verification/preview.jpg', directory: '/other-project/verification', target: remote },
  })]);
  expect(f.native.mock.calls.some(([name, input]) => name === 'resources.read' && 'path' in input)).toBe(false);
  f.reads[0]({ kind: 'image', lease: 'remote-image', thumbnail: 'remote-thumbnail', width: 446, height: 964 }); await flush();
  expect(f.image().props.src).toBe('remote-thumbnail');
  expect(f.image().props.galleryEligible).toBe(true);
  f.dispose(); await flush();
  expect(f.native.mock.calls).toContainEqual(['resources.release', { lease: 'remote-image' }]);
});

it('retries failed remote reads with the same remote authority', async () => {
  const target = { hubId: 'hub', hostId: 'peer', instanceId: 'instance' };
  const f = fixture(target, { desktop: true }); f.sync(); await flush();
  f.reads[0]({ kind: 'binary', lease: 'failed' }); await flush();
  expect(f.image().props.showLoadingPlaceholder).toBe(false);
  (f.button('attachment-preview-retry')!.props.onPress as () => void)(); await flush();
  expect(f.native.mock.calls.filter(([name]) => name === 'resources.read').map(([, input]) => input.source)).toEqual(
    Array(2).fill({ kind: 'remoteFile', path: '/work/a.png', name: 'a.png', directory: '/work', target }));
  f.reads[1]({ kind: 'image', lease: 'valid', thumbnail: 'retried' }); await flush();
  expect(f.image().props.src).toBe('retried');
  f.dispose(); await flush();
});

it('a remote card cannot open a local file or fetch an unrelated network URL', async () => {
  const f = fixture({ hubId: 'hub', hostId: 'remote', instanceId: 'instance' });
  f.replace('https://other.example/private.png');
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
  expect(f.image().props.src).toBe('');
  expect(f.native.mock.calls).toContainEqual(['resources.release', { lease: 'local-file' }]);
  f.sync(); await flush();
  expect(f.reads).toHaveLength(1);
  f.dispose(); await flush();
});

it('keeps cached thumbnails separate across remote instances, generations and the Hub', async () => {
  const peer = { hubId: 'hub', hostId: 'peer', instanceId: 'first', scopeGeneration: '1' };
  const first = fixture(peer, { desktop: true }); first.sync(); await flush();
  first.reads[0]({ kind: 'image', lease: 'peer-image', thumbnail: 'peer-thumbnail', size: 24 }); await flush();
  first.dispose(); await flush();
  for (const target of [peer, { ...peer, instanceId: 'second' }, { ...peer, scopeGeneration: '2' }, undefined]) {
    const next = fixture(target, { desktop: true, preserveDesktopCache: true }); next.sync(); await flush();
    expect(next.image().props.src).toBe(target === peer ? 'peer-thumbnail' : '');
    expect(next.reads).toHaveLength(target === peer ? 0 : 1);
    next.reads[0]?.({ kind: 'image', lease: 'other', thumbnail: 'other-thumbnail', size: 24 }); await flush();
    next.dispose(); await flush();
  }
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
  expect(f.nodes().find(n => n.props.testID === 'attachment-preview-artwork')?.props.src).toMatch(/^data:image\/svg\+xml,/);
  expect(f.button('attachment-preview-retry')?.props.accessibilityLabel).toContain('chat.fileAttachment.image.loadFailed');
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

it('on desktop, window blur and refocus (lifecycle active -> inactive -> active) keeps loaded images and direct URLs without releasing or re-reading', async () => {
  const f = fixture(undefined, { desktop: true });
  f.sync();
  await flush();
  expect(f.reads).toHaveLength(1);
  f.reads[0]({ kind: 'image', lease: 'desk-focus', thumbnail: 'data:image/png;base64,focus', width: 120, height: 80 });
  await flush();
  expect(f.image().props.src).toBe('data:image/png;base64,focus');
  expect(f.image().props.active).toBe(true);

  f.setLifecycle('inactive');
  f.sync();
  await flush();
  expect(f.image().props.src).toBe('data:image/png;base64,focus');
  expect(f.image().props.active).toBe(true);
  expect(f.native.mock.calls.some(([name]) => name === 'resources.release')).toBe(false);

  f.setLifecycle('active');
  f.sync();
  await flush();
  expect(f.image().props.src).toBe('data:image/png;base64,focus');
  expect(f.reads).toHaveLength(1);
  expect(f.native.mock.calls.some(([name]) => name === 'resources.release')).toBe(false);

  // Direct external URLs also keep src stable across window blur/focus.
  f.replace('https://cdn.example/diagram.png');
  f.sync();
  await flush();
  expect(f.image().props.src).toBe('https://cdn.example/diagram.png');
  f.setLifecycle('inactive');
  f.sync();
  await flush();
  expect(f.image().props.src).toBe('https://cdn.example/diagram.png');
  f.setLifecycle('active');
  f.sync();
  await flush();
  expect(f.image().props.src).toBe('https://cdn.example/diagram.png');
  expect(f.reads).toHaveLength(1);

  f.dispose();
  await flush();
});

it('on desktop, warm-pool hide/show keeps loaded images, cancels in-flight reads when hidden, and clears on runtime scope change', async () => {
  const f = fixture(undefined, { desktop: true });
  f.sync();
  await flush();
  expect(f.reads).toHaveLength(1);

  // Hiding while in-flight cancels the pending read; showing again starts a fresh read.
  f.hide();
  f.sync();
  await flush();
  expect(f.native.mock.calls.some(([name]) => name === 'resources.cancel')).toBe(true);
  f.reads[0]({ kind: 'image', lease: 'late-hidden', thumbnail: 'data:image/png;base64,late' });
  await flush();
  expect(f.native.mock.calls).toContainEqual(['resources.release', { lease: 'late-hidden' }]);

  f.show();
  f.sync();
  await flush();
  expect(f.reads).toHaveLength(2);
  f.reads[1]({ kind: 'image', lease: 'warm-kept', thumbnail: 'data:image/png;base64,warm' });
  await flush();
  expect(f.image().props.src).toBe('data:image/png;base64,warm');

  // Once loaded, warm-pool hide/show keeps src & lease without re-reading.
  f.hide();
  f.sync();
  await flush();
  expect(f.image().props.src).toBe('data:image/png;base64,warm');
  expect(f.native.mock.calls.some(([name, input]) => name === 'resources.release' && input.lease === 'warm-kept')).toBe(false);

  f.show();
  f.sync();
  await flush();
  expect(f.image().props.src).toBe('data:image/png;base64,warm');
  expect(f.reads).toHaveLength(2);

  // Runtime scope invalidation MUST still clear src and release the held lease.
  f.setScope({ hostID: 'fixture-host', lease: 'rotated-authority' });
  f.sync();
  await flush();
  expect(f.image().props.src).toBe('');
  expect(f.native.mock.calls).toContainEqual(['resources.release', { lease: 'warm-kept' }]);

  f.dispose();
  await flush();
});

it('on mobile, losing foreground lifecycle still clears src and releases the lease immediately', async () => {
  const f = fixture(undefined, { desktop: false });
  f.sync();
  await flush();
  f.reads[0]({ kind: 'image', lease: 'mobile-lease', thumbnail: 'data:image/png;base64,mob' });
  await flush();
  expect(f.image().props.src).toBe('data:image/png;base64,mob');

  f.setLifecycle('inactive');
  f.sync();
  await flush();
  expect(f.image().props.src).toBe('');
  expect(f.native.mock.calls).toContainEqual(['resources.release', { lease: 'mobile-lease' }]);

  f.dispose();
  await flush();
});

it('desktop chat statusCurrent and desktop media gallery slides opt out of foreground-only lifecycle gating', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const desktopChatSrc = readFileSync(path.join(dir, 'desktop-chat.tsx'), 'utf8');
  expect(desktopChatSrc).toContain('const statusCurrent = createActive(() => current() && chat.active() && viewActive(), false);');

  const gallerySrc = readFileSync(path.join(dir, 'native-media-gallery.tsx'), 'utf8');
  expect(gallerySrc).toContain('createActive(() => props.active() && sameRuntimeScope(props.scope, app.runtimeScope()), !platform?.desktop)');
});

it('on desktop, remounting a card hits the synchronous JS display cache with zero IPC reads and isolates by RuntimeScope', async () => {
  const f1 = fixture(undefined, { desktop: true });
  f1.sync();
  await flush();
  expect(f1.reads).toHaveLength(1);
  f1.reads[0]({ kind: 'image', lease: 'first-lease', thumbnail: 'data:image/png;base64,cached-png', width: 320, height: 180 });
  await flush();
  expect(f1.image().props.src).toBe('data:image/png;base64,cached-png');
  f1.dispose();
  await flush();

  // Fresh mount (e.g. virtual list recycle, session switch beyond warm pool, or second window):
  // src is ready synchronously on frame 0 before any effect runs, with zero resources.read calls.
  const f2 = fixture(undefined, { desktop: true, preserveDesktopCache: true });
  expect(f2.image().props.src).toBe('data:image/png;base64,cached-png');
  expect(f2.image().props.width).toBe(320);
  expect(f2.image().props.height).toBe(180);
  f2.sync();
  await flush();
  expect(f2.reads).toHaveLength(0);
  f2.dispose();
  await flush();

  // Different RuntimeScope lease MUST NOT inherit the previous scope's cached thumbnail.
  const f3 = fixture(undefined, {
    desktop: true,
    preserveDesktopCache: true,
    scope: { hostID: 'fixture-host', lease: 'rotated-authority' },
  });
  expect(f3.image().props.src).toBe('');
  f3.sync();
  await flush();
  expect(f3.reads).toHaveLength(1);
  f3.reads[0]({ kind: 'image', lease: 'rotated-lease', thumbnail: 'data:image/png;base64,rotated' });
  await flush();
  expect(f3.image().props.src).toBe('data:image/png;base64,rotated');
  f3.dispose();
  await flush();
});

it('on desktop, stale cached mutable images render immediately while silently revalidating in background', async () => {
  const scope = { hostID: 'fixture-host', lease: 'fixture-authority' };
  desktopImageCache.clearDesktopImageCache();
  desktopImageCache.setDesktopImageThumbnail(
    scope,
    '/work/a.png',
    { kind: 'image', preview: 'quicklook', lease: 'old', size: 12, thumbnail: 'data:image/png;base64,old-cached', width: 100, height: 80 },
    false,
    Date.now() - desktopImageCache.DESKTOP_IMAGE_FRESH_TTL_MS - 1_000,
  );

  const f = fixture(undefined, { desktop: true, preserveDesktopCache: true, scope });
  // Immediate frame-0 display from stale cache (no blank flash).
  expect(f.image().props.src).toBe('data:image/png;base64,old-cached');
  f.sync();
  await flush();
  // Quiet background revalidation fires once.
  expect(f.reads).toHaveLength(1);
  f.reads[0]({ kind: 'image', lease: 'fresh-lease', thumbnail: 'data:image/png;base64,updated-png', width: 200, height: 120 });
  await flush();
  expect(f.image().props.src).toBe('data:image/png;base64,updated-png');
  expect(f.image().props.width).toBe(200);
  f.dispose();
  await flush();
});

it('desktop loaded-image cache hashes large data URIs compactly and supports error eviction', () => {
  desktopImageCache.clearDesktopImageCache();
  const largeDataUri = `data:image/png;base64,${'A'.repeat(20_000)}`;
  const key = desktopImageCache.desktopImageSrcKey(largeDataUri);
  expect(key).toBeTruthy();
  expect(key!.length).toBeLessThan(80);
  expect(desktopImageCache.hasDesktopLoadedImage(largeDataUri)).toBe(false);

  desktopImageCache.markDesktopImageLoaded(largeDataUri, { width: 640, height: 480 });
  expect(desktopImageCache.hasDesktopLoadedImage(largeDataUri)).toBe(true);
  expect(desktopImageCache.getDesktopLoadedImageSize(largeDataUri)).toEqual({ width: 640, height: 480 });

  desktopImageCache.forgetDesktopImageLoaded(largeDataUri);
  expect(desktopImageCache.hasDesktopLoadedImage(largeDataUri)).toBe(false);
});

it('passes bounded default frameWidth and container maxFrameWidth instead of raw window width, and keeps desktop thumbnail errors compact', async () => {
  const f = fixture(undefined, { desktop: true, windowWidth: 1440, maxWidth: 420 });
  f.sync();
  await flush();
  expect(f.image().props.frameWidth).toBe(280);
  expect(f.image().props.maxFrameWidth).toBe(420);

  f.reads[0]({ kind: 'binary', lease: 'bad-full' });
  await flush();
  expect(f.nodes().filter(n => n.type === 'Text').flatMap(n => n.children)).toEqual(['chat.questionDelegate.retry']);
  f.dispose();
  await flush();

  const thumb = fixture(undefined, { desktop: true, messageThumbnail: true, windowWidth: 1440 });
  thumb.sync();
  await flush();
  expect(thumb.image().props.frameWidth).toBe(96);
  expect(thumb.image().props.maxFrameWidth).toBe(96);
  thumb.reads[0]({ kind: 'binary', lease: 'bad-thumb' });
  await flush();
  const thumbTexts = thumb.nodes().filter(n => n.type === 'Text').flatMap(n => n.children);
  expect(thumbTexts).not.toContain('chat.fileAttachment.image.loadFailed');
  expect(thumbTexts).toContain('chat.questionDelegate.retry');
  expect(thumb.nodes().some(n => n.props.testID === 'attachment-preview-artwork')).toBe(false);
  thumb.dispose();
  await flush();
});
