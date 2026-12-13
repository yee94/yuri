import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { directResourcePreviewKind, resourceCanPreview, resourceName, resourcePath } from './resources-model';
import { bindResourceRead } from './resources-request';
import * as scopeModule from './runtime-scope';

const root = path.dirname(fileURLToPath(import.meta.url));
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const scope = (hostID = 'A', suffix = '1') => ({ hostID, lease: `00000000-0000-4000-8000-${suffix.padStart(12, '0')}` });

type Node = { type: string; props: Record<string, unknown>; children: unknown[] };

function createDirectHarness() {
  let receipt: scopeModule.RuntimeScope | null = scope();
  let generation = 1;
  let activeLifecycle = 'active';
  let serial = 0;
  const cleanups: Array<() => void> = [];
  const effects: Array<() => void> = [];

  let readResolver: ((value: unknown) => void) | undefined;
  let readRejecter: ((cause: Error) => void) | undefined;
  let presentResolver: ((value: unknown) => void) | undefined;
  let presentRejecter: ((cause: Error) => void) | undefined;
  let holdPresent = false;

  const native = vi.fn((name: string, _body?: Record<string, unknown>, _options?: { timeout?: number }) => {
    if (name === 'resources.read') {
      return new Promise((resolve, reject) => {
        readResolver = resolve;
        readRejecter = reject;
      });
    }
    if (name === 'resources.present' && holdPresent) {
      return new Promise((resolve, reject) => {
        presentResolver = resolve;
        presentRejecter = reject;
      });
    }
    return Promise.resolve({ completed: false });
  });

  const makeSignal = <T,>(initial: T) => {
    let value = initial;
    const listeners = new Set<() => void>();
    const read = () => value;
    read.set = (next: T) => {
      if (Object.is(value, next)) return;
      value = next;
      for (const listener of [...listeners]) listener();
    };
    return read;
  };

  const source = readFileSync(path.join(root, 'direct-resource-preview.tsx'), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'h',
      jsxFragmentFactory: 'Fragment',
    },
  }).outputText;

  const modules: Record<string, unknown> = {
    nsh: {
      signal: makeSignal,
      computed: (fn: () => unknown) => fn,
      cleanup: (fn: () => void) => cleanups.push(fn),
      effect: (fn: () => void) => effects.push(fn),
      untracked: (fn: () => unknown) => fn(),
      lifecycle: () => activeLifecycle,
      reduceMotion: () => false,
      batch: (fn: () => unknown) => fn(),
      View: 'View',
      Image: 'Image',
    },
    './kit': {
      createActive: (active: () => boolean = () => true, requireLifecycle = true) => {
        const alive = makeSignal(true);
        cleanups.push(() => alive.set(false));
        return () => alive() && active() && (!requireLifecycle || activeLifecycle === 'active');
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
    './Icon': { Icon: 'Icon' },
    './i18n': { t: (key: string) => key },
    './model': { id: () => `req-${++serial}` },
    './native-image-preview': { NativeImagePreview: 'NativeImagePreview' },
    './native-media-save': { createNativeMediaSaver: () => async () => 'saved' },
    './resource-raster-presentation': { ResourceRasterPresentation: 'ResourceRasterPresentation' },
    './resources-model': { directResourcePreviewKind, resourceCanPreview, resourceName, resourcePath },
    './resources-request': { bindResourceRead },
    './runtime': { native },
    './runtime-scope': scopeModule,
    './state': { app: { runtimeScope: () => receipt }, epoch: () => generation },
  };

  const render = (type: string | ((props: Record<string, unknown>) => Node), props: Record<string, unknown> | null, ...children: unknown[]): Node => {
    if (typeof type === 'function') return type({ ...props, children });
    return { type, props: props ?? {}, children };
  };

  const exports: Record<string, (props: Record<string, unknown>) => Node | null> = {};
  vm.runInNewContext(compiled, {
    exports,
    require: (name: string) => {
      if (!(name in modules)) throw new Error(`Unexpected import ${name}`);
      return modules[name];
    },
    h: render,
    Fragment: 'Fragment',
    queueMicrotask,
  });

  return {
    mount: (props: Record<string, unknown>) => exports.DirectResourcePreview!(props),
    native,
    runEffects: () => effects.forEach(fn => fn()),
    dispose: () => cleanups.splice(0).reverse().forEach(fn => fn()),
    resolveRead: (value: unknown) => readResolver?.(value),
    rejectRead: (cause: Error) => readRejecter?.(cause),
    setHoldPresent: (hold: boolean) => { holdPresent = hold; },
    resolvePresent: (value: unknown = { completed: false }) => presentResolver?.(value),
    rejectPresent: (cause: Error) => presentRejecter?.(cause),
    setScope: (next: scopeModule.RuntimeScope | null) => { receipt = next; generation++; },
    setLifecycle: (next: string) => { activeLifecycle = next; },
  };
}

describe('directResourcePreviewKind', () => {
  it('routes raster images to direct image preview and video/audio to direct media preview', () => {
    for (const file of ['shot.png', 'photo.JPG', 'anim.gif', 'pic.webp', 'live.heic', 'scan.bmp', 'fig.tiff']) {
      expect(directResourcePreviewKind(`/work/${file}`), file).toBe('image');
    }
    for (const file of ['clip.mp4', 'demo.MOV', 'movie.m4v', 'clip.webm', 'song.mp3', 'voice.wav', 'note.m4a', 'track.flac']) {
      expect(directResourcePreviewKind(`/work/${file}`), file).toBe('media');
    }
    for (const file of ['index.ts', 'readme.md', 'page.html', 'doc.pdf', 'logo.svg', 'stream.m3u8', 'manifest.mpd', 'archive.zip']) {
      expect(directResourcePreviewKind(`/work/${file}`), file).toBeNull();
    }
  });
});

describe('DirectResourcePreview contract', () => {
  it('opens NativeImagePreview directly for PNG without any sheet and retires lease on close', async () => {
    const h = createDirectHarness();
    const onClose = vi.fn();
    const onError = vi.fn();
    let owner: { retire(): Promise<void> } | undefined;

    const node = h.mount({
      kind: 'file',
      directory: '/work',
      path: '/work/shot.png',
      expectedHost: scope(),
      active: true,
      retirementOwner: (value: { retire(): Promise<void> }) => { owner = value; },
      onClose,
      onError,
    });

    expect(node?.type).toBe('NativeImagePreview');
    expect(node?.props.open).toBe(true);
    h.runEffects();
    expect(h.native).toHaveBeenCalledWith('resources.read', {
      path: '/work/shot.png',
      requestId: 'req-1',
      expectedHost: scope(),
    });

    h.resolveRead({ kind: 'image', lease: 'img-lease-1', thumbnail: 'data:image/png;base64,AA==', width: 800, height: 600, size: 100 });
    await flush();

    (node!.props.onClosed as () => void)();
    await flush();

    expect(h.native).toHaveBeenCalledWith('resources.close', { lease: 'img-lease-1' });
    expect(h.native).toHaveBeenCalledWith('resources.release', { lease: 'img-lease-1' });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(owner).toBeDefined();
    h.dispose();
  });

  it('reads MP4 and launches resources.present directly without sheet, then releases lease when finished', async () => {
    const h = createDirectHarness();
    h.setHoldPresent(true);
    const onClose = vi.fn();
    const onFallback = vi.fn();
    const onError = vi.fn();

    const node = h.mount({
      kind: 'file',
      directory: '/work',
      path: '/work/v6-interactive-glass-tiers.mp4',
      expectedHost: scope(),
      active: true,
      onClose,
      onFallback,
      onError,
    });

    expect(node).toBeNull();
    h.runEffects();
    expect(h.native).toHaveBeenCalledWith('resources.read', {
      path: '/work/v6-interactive-glass-tiers.mp4',
      requestId: 'req-1',
      expectedHost: scope(),
    });

    h.resolveRead({ kind: 'video', preview: 'avkit', lease: 'vid-lease-1', size: 1024 });
    await flush();

    expect(h.native).toHaveBeenCalledWith('resources.present', {
      lease: 'vid-lease-1',
      action: 'preview',
    }, { timeout: 0 });
    expect(onClose).not.toHaveBeenCalled();

    h.resolvePresent({ completed: false });
    await flush();

    expect(h.native).toHaveBeenCalledWith('resources.close', { lease: 'vid-lease-1' });
    expect(h.native).toHaveBeenCalledWith('resources.release', { lease: 'vid-lease-1' });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onFallback).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    h.dispose();
  });

  it('falls back cleanly on unsupported codec after releasing its lease', async () => {
    const h = createDirectHarness();
    const onClose = vi.fn();
    const onFallback = vi.fn();
    const onError = vi.fn();

    h.mount({
      kind: 'file',
      directory: '/work',
      path: '/work/codec.webm',
      expectedHost: scope(),
      active: true,
      onClose,
      onFallback,
      onError,
    });

    h.runEffects();
    h.resolveRead({ kind: 'video', preview: 'unsupported', lease: 'unsupported-lease', size: 512 });
    await flush();

    expect(h.native).not.toHaveBeenCalledWith('resources.present', expect.anything(), expect.anything());
    expect(h.native).toHaveBeenCalledWith('resources.close', { lease: 'unsupported-lease' });
    expect(h.native).toHaveBeenCalledWith('resources.release', { lease: 'unsupported-lease' });
    expect(onFallback).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    h.dispose();
  });

  it('waits for presentationReady before presenting over an open iOS sheet and reports read errors', async () => {
    const h = createDirectHarness();
    let ready = false;
    const onClose = vi.fn();
    const onError = vi.fn();

    h.mount({
      kind: 'file',
      directory: '/work',
      path: '/work/clip.mp4',
      expectedHost: scope(),
      active: true,
      presentationOwner: 'sheet-anchor-1',
      presentationReady: () => ready,
      onClose,
      onError,
    });

    h.runEffects();
    expect(h.native).not.toHaveBeenCalled();

    ready = true;
    h.runEffects();
    expect(h.native).toHaveBeenCalledWith('resources.read', expect.objectContaining({ path: '/work/clip.mp4' }));

    h.rejectRead(new Error('network_down'));
    await flush();

    expect(onError).toHaveBeenCalledWith('mobile.files.error.readUnavailable');
    expect(onClose).toHaveBeenCalledOnce();
    h.dispose();
  });

  it('cancels in-flight media read on retirement without firing a spurious error toast', async () => {
    const h = createDirectHarness();
    const onClose = vi.fn();
    const onError = vi.fn();
    let owner: { retire(): Promise<void> } | undefined;

    h.mount({
      kind: 'file',
      directory: '/work',
      path: '/work/slow.mp4',
      expectedHost: scope(),
      active: true,
      retirementOwner: (value: { retire(): Promise<void> }) => { owner = value; },
      onClose,
      onError,
    });

    h.runEffects();
    expect(h.native).toHaveBeenCalledWith('resources.read', expect.objectContaining({ requestId: 'req-1' }));

    await owner!.retire();
    expect(h.native).toHaveBeenCalledWith('resources.cancel', { requestId: 'req-1' });
    h.rejectRead(new Error('cancelled'));
    await flush();

    expect(onError).not.toHaveBeenCalled();
    h.dispose();
  });
});

describe('headless NSH engine direct preview integration', () => {
  it('shows binary download progress in ResourcePreview and opens MP4 and PNG directly', () => {
    const temporary = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), 'direct-resource-preview-'));
    const entry = path.join(temporary, 'fixture.tsx');
    const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=';
    writeFileSync(entry, `
import { host, mount, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { SessionResourceSheet } from ${JSON.stringify(path.join(root, 'resource-navigation.tsx'))};
import { ResourcePreview, ResourcesBrowser } from ${JSON.stringify(path.join(root, 'resources.tsx'))};
import { app } from ${JSON.stringify(path.join(root, 'state.ts'))};

const scope = { hostID: 'fixture', lease: '00000000-0000-4000-8000-000000000001' };

function Fixture() {
  const mode = signal<'home' | 'browser' | 'apk'>('home');
  const activePath = signal<string | null>(null);
  const events = signal<string[]>([]);
  const log = (value: string) => events.set([...events(), value]);
  const originalCall = host.call;
  const originalOn = host.on;
  let progress: ((value: unknown) => void) | undefined;
  host.on = (name, listener) => {
    if (name !== 'resources.progress') return originalOn(name, listener);
    progress = listener;
    return () => { progress = undefined; };
  };
  host.available = () => true;
  host.call = async <T,>(name: string, data?: unknown, options?: { timeout?: number }): Promise<T> => {
    const input = (data ?? {}) as Record<string, unknown>;
    if (name === 'runtime.request' && String(input.path).startsWith('/api/fs/list')) {
      return { status: 200, body: { entries: [
        { path: '/work/demo.mp4', isDirectory: false, size: 1024 },
        { path: '/work/photo.png', isDirectory: false, size: 256 },
        { path: '/work/unsupported.webm', isDirectory: false, size: 512 },
      ] } } as T;
    }
    if (name === 'resources.read') {
      const filePath = String(input.path ?? '');
      log('read:' + filePath);
      if (filePath.endsWith('.apk')) return { kind: 'binary', preview: 'unsupported', lease: 'apk', size: 1024 } as T;
      if (filePath.endsWith('.png')) return { kind: 'image', lease: 'lease:' + filePath, thumbnail: ${JSON.stringify(pixel)}, width: 64, height: 64, size: 256 } as T;
      if (filePath.endsWith('unsupported.webm')) return { kind: 'video', preview: 'unsupported', lease: 'lease:' + filePath, size: 512 } as T;
      if (filePath.endsWith('.mp4')) return { kind: 'video', preview: 'avkit', lease: 'lease:' + filePath, size: 1024 } as T;
      return { kind: 'text', lease: 'lease:' + filePath, text: 'plain text', size: 10 } as T;
    }
    if (name === 'resources.present') {
      log('present:' + String(input.lease) + ':' + String(input.action) + ':' + String(options?.timeout));
      if (input.lease === 'apk') {
        progress?.({ lease: 'apk', received: 0, total: 1024 });
        return new Promise<T>(() => {});
      }
      return { completed: false } as T;
    }
    if (name === 'resources.release') {
      log('release:' + String(input.lease));
      return true as T;
    }
    if (name === 'resources.close' || name === 'resources.cancel') return true as T;
    return originalCall<T>(name, data, options);
  };
  app.runtimeScope.set(scope);
  return (
    <View class="flex-1 bg-background p-4 gap-2">
      <Button testID="open-mp4" onPress={() => activePath.set('/work/v6.mp4')}><Text>Open MP4</Text></Button>
      <Button testID="open-png" onPress={() => activePath.set('/work/shot.png')}><Text>Open PNG</Text></Button>
      <Button testID="open-apk" onPress={() => mode.set('apk')}><Text>Open APK</Text></Button>
      <Button testID="next-chunk" onPress={() => progress?.({ lease: 'apk', received: 384, total: 1024 })}><Text>Next chunk</Text></Button>
      <If when={mode() === 'apk'}><ResourcePreview directory="/work" path="/work/build.apk" expectedHost={scope} onClose={() => mode.set('home')} /></If>
      <Button testID="open-unsupported" onPress={() => activePath.set('/work/unsupported.webm')}><Text>Open Unsupported</Text></Button>
      <Button testID="open-browser" onPress={() => mode.set('browser')}><Text>Open Browser</Text></Button>
      <Text testID="events">{events().join('|')}</Text>
      <If when={mode() === 'browser'}>
        <View class="flex-1"><ResourcesBrowser directory="/work" expectedHost={scope} /></View>
      </If>
      <Each of={activePath() ? [activePath()!] : []}>{file => (
        <SessionResourceSheet directory="/work" path={file()} expectedHost={scope} onClose={() => { log('closed:' + file()); activePath.set(null); }} />
      )}</Each>
    </View>
  );
}
mount(Fixture);
`);
    writeFileSync(path.join(temporary, 'nsh.json'), JSON.stringify({
      name: 'Direct resource preview test',
      id: 'example.yuri.direct-resource-preview',
      version: '0.1.0',
      build: 1,
      theme: path.join(root, 'theme.json'),
      capabilities: { clipboard: true },
    }));
    try {
      const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', entry], {
        cwd: temporary,
        encoding: 'utf8',
        timeout: 60_000,
        input: [
          // 1. Direct MP4: no session-resource-sheet, direct resources.present with timeout:0, then released & closed.
          'await app.press("id:open-mp4");',
          'await app.waitUntil(() => app.texts().some(t => t.includes("present:lease:/work/v6.mp4:preview:0") && t.includes("release:lease:/work/v6.mp4") && t.includes("closed:/work/v6.mp4")));',
          'expect(app.shows("id:session-resource-sheet")).toBe(false);',
          // 2. Direct PNG: opens NativeImagePreview directly without session-resource-sheet; closing releases lease.
          'await app.press("id:open-png");',
          'await app.waitFor("id:image-preview-close");',
          'expect(app.shows("id:session-resource-sheet")).toBe(false);',
          'await app.press("id:image-preview-close");',
          'await app.waitFor("id:image-preview-close", { state: "gone" });',
          'await app.waitUntil(() => app.texts().some(t => t.includes("release:lease:/work/shot.png") && t.includes("closed:/work/shot.png")));',
          // 3. Unsupported codec falls back to sheet with Save/Share and unavailable message.
          'await app.press("id:open-unsupported");',
          'await app.waitFor("id:session-resource-sheet");',
          'await app.waitFor("id:resource-preview-unavailable");',
          'await app.press("id:session-resource-close");',
          'await app.waitFor("id:session-resource-sheet", { state: "gone" });',
          'await app.press("id:open-apk");',
          'await app.waitFor("id:resource-preview-unavailable");',
          'await app.press("id:resource-save");',
          'await app.waitFor("id:resource-binary-progress");',
          'await app.waitFor("text:0%");',
          'await app.press("id:next-chunk");',
          'await app.waitFor("text:38%");',
          'expect(app.shows("id:resource-preview-unavailable")).toBe(false);',
          'await app.press("id:session-resource-back");',
          'await app.waitFor("id:resource-binary-progress", { state: "gone" });',
          // 4. ResourcesBrowser: tapping MP4 and PNG directly previews without leaving the file list.
          'await app.press("id:open-browser");',
          'await app.waitFor("text:demo.mp4");',
          'await app.press("text:demo.mp4");',
          'await app.waitUntil(() => app.texts().some(t => t.includes("present:lease:/work/demo.mp4:preview:0") && t.includes("release:lease:/work/demo.mp4")));',
          'expect(app.shows("id:resource-search")).toBe(true);',
          'await app.press("text:photo.png");',
          'await app.waitFor("id:image-preview-close");',
          'await app.press("id:image-preview-close");',
          'await app.waitFor("id:image-preview-close", { state: "gone" });',
          'await app.waitUntil(() => app.texts().some(t => t.includes("release:lease:/work/photo.png")));',
          'expect(app.shows("id:resource-search")).toBe(true);',
          // 5. Unsupported codec in ResourcesBrowser falls back to ResourcePreview.
          'await app.press("text:unsupported.webm");',
          'await app.waitFor("id:resource-preview-unavailable");',
        ].join('\n'),
      });
      expect(result.error, result.stdout + result.stderr).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }, 75_000);
});
