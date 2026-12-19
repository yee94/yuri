import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import * as desktopImageCache from './desktop-image-cache';
import * as previewModel from './native-image-preview-model';
import * as imageViewerTransform from '../ui/src/components/chat/message/imageViewerTransform';

type Node = { type: string; props: Record<string, unknown>; children: unknown[] };

function mountContentImage(initial: { src?: string; showLoadingPlaceholder?: boolean; active?: boolean; width?: number; height?: number; frameWidth?: number; maxFrameWidth?: number; frameHeight?: number; desktop?: boolean; preserveDesktopCache?: boolean }) {
  if (!initial.preserveDesktopCache) desktopImageCache.clearDesktopImageCache();
  let src = initial.src ?? '';
  let showLoadingPlaceholder = initial.showLoadingPlaceholder ?? true;
  let active = initial.active ?? true;
  let width = initial.width;
  let height = initial.height;
  const effects: Array<() => void> = [];
  const cleanups: Array<() => void> = [];
  const showCopyMenu = vi.fn<(src: string, at: { x: number; y: number }, current: () => boolean) => void>();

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

  const anim = () => {
    const node = {
      set: vi.fn(),
      timing: vi.fn(),
      stop: vi.fn(),
      interpolate: () => node,
      mul: () => node,
      div: () => node,
    };
    return node;
  };

  const modules: Record<string, unknown> = {
    nsh: {
      View: 'View',
      Text: 'Text',
      Image: 'Image',
      Scroll: 'Scroll',
      Video: 'Video',
      platform: { os: initial.desktop ? 'macos' : 'ios', desktop: initial.desktop === true },
      colorScheme: () => 'dark',
      keymap: { bind: () => () => {} },
      Easing: { bezier: () => () => 0 },
      reduceMotion: () => false,
      safeArea: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
      windowSize: () => ({ width: 390, height: 844 }),
      createAnimatedValue: anim,
      computed: (fn: () => unknown) => fn,
      signal: (initialValue: unknown) => {
        let value = initialValue;
        return Object.assign(() => value, { set(next: unknown) { value = next; } });
      },
      effect: (fn: () => void) => { effects.push(fn); },
      cleanup: (fn: () => void) => { cleanups.push(fn); },
      untracked: (fn: () => unknown) => fn(),
      batch: (fn: () => unknown) => fn(),
    },
    './kit/store': {
      createActive: (active: () => boolean = () => true) => {
        let alive = true;
        cleanups.push(() => { alive = false; });
        return () => alive && active();
      },
      createTimeout: () => {
        let handle: ReturnType<typeof setTimeout> | undefined;
        const clear = () => { if (handle !== undefined) { clearTimeout(handle); handle = undefined; } };
        cleanups.push(clear);
        return { clear, schedule: (fn: () => void, ms: number) => { clear(); handle = setTimeout(() => { handle = undefined; fn(); }, Math.max(0, ms)); }, active: () => handle !== undefined };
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
    'nsh/base': { Button: 'Button', Dialog: 'Dialog' },
    './Icon': { Icon: 'Icon' },
    './i18n': { t: (key: string) => key },
    './glass-surface': { hasMacGlass: () => false },
    './windows-caption': { windowsCaption: () => ({ height: 0 }) },
    './image-loading-placeholder': { NativeImageLoadingPlaceholder: 'LoadingPlaceholder' },
    './native-media-save': {
      MOBILE_MEDIA_CIRCLE_BG: 'rgba(102, 102, 102, 0.92)',
      MOBILE_MEDIA_CIRCLE_SIZE: 32,
      MOBILE_MEDIA_HIT_SIZE: 36,
      NativeMediaSaveButton: 'NativeMediaSaveButton',
    },
    './desktop-image-cache': desktopImageCache,
    './native-image-copy': { showNativeImageCopyMenu: showCopyMenu },
    './native-image-preview-model': previewModel,
    '../ui/src/components/chat/message/imageViewerTransform': imageViewerTransform,
  };

  const output = ts.transpileModule(
    readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'native-image-preview.tsx'), 'utf8'),
    {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, jsxFactory: 'h' },
      transformers: { after: [lazy] },
    },
  ).outputText;

  const exports: { NativeContentImage?: (props: object) => Node } = {};
  vm.runInNewContext(output, {
    exports,
    If: 'If',
    Each: 'Each',
    h: (type: string | ((props: object) => Node), props: Node['props'], ...children: unknown[]) => {
      if (type === 'If') return { type, props, children };
      if (type === 'Each') return { type: 'View', props: {}, children: (props.of as unknown[]).map(value => (children[0] as (read: () => unknown) => Node)(() => value)) };
      if (typeof type === 'function') {
        if (type.name === 'NativeImagePreview') return { type: 'NativeImagePreview', props, children };
        return type(props);
      }
      return { type, props, children };
    },
    require: (name: string) => {
      if (name === './appearance-colors') return modules.nsh;
      if (!(name in modules)) throw Error('Unexpected import: ' + name);
      return modules[name];
    },
  });

  const tree = exports.NativeContentImage!({
    get src() { return src; },
    get showLoadingPlaceholder() { return showLoadingPlaceholder; },
    get active() { return active; },
    get width() { return width; },
    get height() { return height; },
    frameWidth: initial.frameWidth,
    maxFrameWidth: initial.maxFrameWidth,
    frameHeight: initial.frameHeight,
    current: () => active,
    thumbnailPosition: 'left',
  });

  const nodes = (value: unknown): Node[] => {
    if (!value || typeof value !== 'object') return [];
    const node = value as Node;
    if (node.type === 'If') return nodes(node.props.when ? node.children[0] : node.props.else);
    return [node, ...node.children.flatMap(child => Array.isArray(child) ? child.flatMap(entry => nodes(entry)) : nodes(child))];
  };

  return {
    sync: () => effects.forEach(fn => fn()),
    dispose: () => cleanups.forEach(fn => fn()),
    root: () => tree,
    showCopyMenu,
    image: () => nodes(tree).find(node => node.type === 'Image'),
    placeholder: () => nodes(tree).find(node => node.type === 'LoadingPlaceholder'),
    setSrc(next: string) { src = next; },
    setShowLoading(next: boolean) { showLoadingPlaceholder = next; },
    setActive(next: boolean) { active = next; },
    setMeta(nextWidth?: number, nextHeight?: number) { width = nextWidth; height = nextHeight; },
  };
}

it('targets the clicked desktop image and retires its menu action when the source changes', () => {
  const source = 'data:image/png;base64,AAA=';
  const view = mountContentImage({ src: source, desktop: true });
  const at = { x: 24, y: 30 };
  const openMenu = view.root().props.onContextMenu as (event: { pagePosition: typeof at }) => void;
  openMenu({ pagePosition: at });
  const [menuSource, menuPosition, current] = view.showCopyMenu.mock.calls[0]!;
  expect(menuSource).toBe(source);
  expect(menuPosition).toEqual(at);
  expect(current()).toBe(true);

  view.setSrc('data:image/png;base64,BBB=');
  expect(current()).toBe(false);
  expect(mountContentImage({ src: source, desktop: false }).root().props.onContextMenu).toBeUndefined();
});

describe('NativeContentImage loading placeholder lifecycle', () => {
  it('hides loading placeholder after onLoad even when the same src effect re-runs', () => {
    const f = mountContentImage({ src: '' });
    f.sync();
    expect(f.placeholder()).toBeDefined();

    f.setSrc('data:image/jpeg;base64,AAA=');
    f.sync();
    expect(f.placeholder()).toBeDefined();
    expect(f.image()).toBeDefined();

    (f.image()!.props.onLoad as (e: { size: { width: number; height: number } }) => void)({ size: { width: 320, height: 240 } });
    expect(f.placeholder()).toBeUndefined();

    // Re-running effects with the same src (e.g. parent row re-render / message stream update) must NOT reset loadedSrc.
    f.sync();
    expect(f.placeholder()).toBeUndefined();
  });

  it('hides loading placeholder even if onLoad fires before the src-change effect runs (synchronous native cache hit)', () => {
    const f = mountContentImage({ src: '' });
    f.sync();

    f.setSrc('data:image/jpeg;base64,BBB=');
    // Native Image fires onLoad synchronously before the queued JS effect executes.
    (f.image()!.props.onLoad as (e: { size: { width: number; height: number } }) => void)({ size: { width: 120, height: 80 } });
    expect(f.placeholder()).toBeUndefined();

    // Effect now runs for the src transition and must see loadedSrc() === nextSrc and keep placeholder dismissed.
    f.sync();
    expect(f.placeholder()).toBeUndefined();
  });

  it('hides loading placeholder even when onLoad reports zero pixel dimensions', () => {
    const f = mountContentImage({ src: 'data:image/jpeg;base64,CCC=' });
    f.sync();
    expect(f.placeholder()).toBeDefined();

    (f.image()!.props.onLoad as (e: { size: { width: number; height: number } }) => void)({ size: { width: 0, height: 0 } });
    expect(f.placeholder()).toBeUndefined();
  });

  it('re-shows loading placeholder when src genuinely changes to a different image, and clears on error', () => {
    const f = mountContentImage({ src: 'data:image/jpeg;base64,FIRST=' });
    f.sync();
    (f.image()!.props.onLoad as (e: { size: { width: number; height: number } }) => void)({ size: { width: 100, height: 100 } });
    expect(f.placeholder()).toBeUndefined();

    f.setSrc('data:image/jpeg;base64,SECOND=');
    f.sync();
    expect(f.placeholder()).toBeDefined();

    (f.image()!.props.onError as () => void)();
    expect(f.placeholder()).toBeUndefined();
    f.dispose();
  });

  it('forwards active state and unmounts loading placeholder when inactive', () => {
    const f = mountContentImage({ src: '', active: true });
    f.sync();
    expect(f.placeholder()?.props.active).toBe(true);
    f.setActive(false);
    expect(f.placeholder()).toBeUndefined();
    f.setActive(true);
    expect(f.placeholder()?.props.active).toBe(true);
    f.dispose();
  });

  it('on desktop, remounting a previously loaded image skips the loading placeholder on frame 0 and resets if onError fires', () => {
    const url = 'https://cdn.example/cached-diagram.png';
    const first = mountContentImage({ src: url, desktop: true });
    first.sync();
    expect(first.placeholder()).toBeDefined();
    (first.image()!.props.onLoad as (e: { size: { width: number; height: number } }) => void)({ size: { width: 400, height: 200 } });
    expect(first.placeholder()).toBeUndefined();
    first.dispose();

    const remounted = mountContentImage({ src: url, desktop: true, preserveDesktopCache: true });
    expect(remounted.placeholder()).toBeUndefined();
    remounted.sync();
    expect(remounted.placeholder()).toBeUndefined();

    // If the cached image later fails to decode, it is forgotten so the next mount shows loading again.
    (remounted.image()!.props.onError as () => void)();
    remounted.dispose();

    const afterError = mountContentImage({ src: url, desktop: true, preserveDesktopCache: true });
    expect(afterError.placeholder()).toBeDefined();
    afterError.dispose();
  });

  it('keeps unfitted, failed, and narrow-container frames bounded by frameWidth and maxFrameWidth', () => {
    const f = mountContentImage({ src: 'https://cdn.example/wide.png', frameWidth: 280, maxFrameWidth: 500, frameHeight: 160, desktop: true });
    f.sync();
    // Before dimensions arrive, unfitted width uses frameWidth (280), not maxFrameWidth (500).
    expect((f.root().props.style as { width: number }).width).toBe(280);

    // Wide panorama (1600x200 => 1280px at height 160) caps to maxFrameWidth (500).
    (f.image()!.props.onLoad as (e: { size: { width: number; height: number } }) => void)({ size: { width: 1600, height: 200 } });
    expect((f.root().props.style as { width: number }).width).toBe(500);

    // Normal 3:2 image narrows to its fitted width (240).
    (f.image()!.props.onLoad as (e: { size: { width: number; height: number } }) => void)({ size: { width: 600, height: 400 } });
    expect((f.root().props.style as { width: number }).width).toBe(240);

    // On decode failure, width falls back to min(frameWidth, maxFrameWidth) instead of overflowing.
    (f.image()!.props.onError as () => void)();
    expect((f.root().props.style as { width: number }).width).toBe(280);
    f.dispose();

    // Narrow container clamps even the unfitted/error frame width to maxFrameWidth.
    const narrow = mountContentImage({ src: '', frameWidth: 280, maxFrameWidth: 180, frameHeight: 160, desktop: true });
    narrow.sync();
    expect((narrow.root().props.style as { width: number }).width).toBe(180);
    narrow.dispose();
  });
});
