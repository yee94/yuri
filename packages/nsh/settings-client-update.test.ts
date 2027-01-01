import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, test, vi } from 'vitest';
import type { ToastMessage } from './error-notice';
import * as releaseMetadata from './settings-about-release';

const root = path.dirname(fileURLToPath(import.meta.url));
const ticks = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

type Signal<T> = { (): T; set(value: T): void; update(fn: (value: T) => T): void };

function createReactiveHarness() {
  let tracking: Set<() => void> | null = null;
  const cleanups: Array<() => void> = [];
  function signal<T>(initial: T): Signal<T> {
    let value = initial;
    const listeners = new Set<() => void>();
    const read = (() => {
      if (tracking) listeners.add(trackingRun!);
      return value;
    }) as Signal<T>;
    read.set = (next: T) => {
      if (Object.is(value, next)) return;
      value = next;
      for (const listener of [...listeners]) listener();
    };
    read.update = fn => read.set(fn(value));
    return read;
  }
  let trackingRun: (() => void) | null = null;
  function effect(fn: () => void | (() => void)) {
    let teardown: void | (() => void);
    const run = () => {
      if (typeof teardown === 'function') teardown();
      const prevTracking = tracking;
      const prevRun = trackingRun;
      tracking = new Set();
      trackingRun = run;
      try { teardown = fn(); } finally {
        tracking = prevTracking;
        trackingRun = prevRun;
      }
    };
    cleanups.push(() => { if (typeof teardown === 'function') teardown(); });
    run();
  }
  function untracked<T>(fn: () => T): T {
    const prevTracking = tracking;
    const prevRun = trackingRun;
    tracking = null;
    trackingRun = null;
    try { return fn(); } finally {
      tracking = prevTracking;
      trackingRun = prevRun;
    }
  }
  function cleanup(fn: () => void) { cleanups.push(fn); }
  return { signal, effect, untracked, cleanup, dispose: () => { for (const fn of cleanups.splice(0)) fn(); } };
}

/** Transpile with a getter wrapper for JSX props so signal reads re-evaluate lazily like NSH's JSX compiler. */
function loadReactiveClientUpdate(options: {
  runtimeReload?: boolean;
  desktop?: boolean;
  os?: 'ios' | 'android' | 'macos';
  windows?: boolean;
  shellVersion?: string;
  runningPackageVersion?: string | null;
  updaterChannels?: Record<string, string>;
  checkForPackage?: () => Promise<unknown>;
  discoverPublicRelease?: (current: string, channel: string) => Promise<{ version: string; notes: string | null } | null>;
  releaseFetch?: releaseMetadata.ReleaseFetch;
  download?: (onProgress?: (p: { received: number; total?: number }) => void) => Promise<void>;
  downloadUpdate?: (onProgress?: (p: { received: number; total?: number }) => void) => Promise<void>;
  installAndRestart?: () => Promise<void>;
  reload?: () => Promise<unknown>;
  restartToPackage?: () => Promise<void>;
  checkForUpdate?: () => Promise<unknown>;
} = {}) {
  const reactive = createReactiveHarness();
  const storage = new Map<string, string>();
  const toastState = reactive.signal<ToastMessage | null>(null);
  const checkForPackage = vi.fn(async (_opts?: Record<string, unknown>) =>
    options.checkForPackage ? options.checkForPackage() : ({ version: '0.4.0-beta.17', build: 17, notes: 'Notes' }));
  const discoverPublicRelease = vi.fn(async (current: string, channel: string) =>
    options.discoverPublicRelease ? options.discoverPublicRelease(current, channel) : null);
  const openUrl = vi.fn(async (_url: string) => ({ opened: true }));
  const downloadPackage = vi.fn(async (onProgress?: (p: { received: number; total?: number }) => void) => {
    if (options.download) {
      await options.download(onProgress);
      return;
    }
    onProgress?.({ received: 100, total: 100 });
  });
  const restartToPackage = vi.fn(async () => {
    if (options.restartToPackage) await options.restartToPackage();
  });
  const checkForUpdate = vi.fn(async () => options.checkForUpdate ? options.checkForUpdate() : null);
  const downloadUpdate = vi.fn(async (onProgress?: (p: { received: number; total?: number }) => void) => {
    if (options.downloadUpdate) {
      await options.downloadUpdate(onProgress);
      return;
    }
    onProgress?.({ received: 100, total: 100 });
  });
  const installAndRestart = vi.fn(async () => {
    if (options.installAndRestart) await options.installAndRestart();
  });
  const installOnQuit = vi.fn(async () => {});
  const restart = vi.fn();
  const nativeCall = vi.fn(async (name: string, _data?: Record<string, unknown>) => {
    if (name === 'runtime.reload') return options.reload ? options.reload() : true;
    if (name === 'desktop.hostUpdate.reply') return null;
    throw new Error(`unexpected native call: ${name}`);
  });
  let updateRequest: ((input: Record<string, unknown>) => Promise<void>) | undefined;
  const host = {
    available: () => true,
    params: {
      ...(options.windows ? { platform: 'windows' } : {}),
      ...(options.runtimeReload === false ? {} : { runtimeReload: true }),
      ...(options.updaterChannels ? { updaterChannels: options.updaterChannels } : {}),
    },
    call: nativeCall,
    on: (name: string, callback: typeof updateRequest) => {
      if (name === 'desktop.hostUpdate.request') updateRequest = callback;
      return () => { updateRequest = undefined; };
    },
  };
  let toastPropReader: (() => ToastMessage | null) | null = null;
  let sheetPropReader: (() => Record<string, unknown>) | null = null;
  const modules: Record<string, unknown> = {
    nsh: {
      batch: (fn: () => void) => fn(),
      cleanup: reactive.cleanup,
      effect: reactive.effect,
      host,
      locale: () => 'zh-CN',
      openUrl,
      platform: options.desktop ? { desktop: true, os: options.os ?? 'macos' } : { desktop: false, os: options.os ?? 'ios' },
      signal: reactive.signal,
      Storage: {
        getItem: async (key: string) => storage.get(key) ?? null,
        setItem: async (key: string, value: string) => { storage.set(key, value); },
      },
      untracked: reactive.untracked,
    },
    'nsh/base': { AlertDialog: { show: async () => ({ action: 'confirm' }) } },
    './confirm-dialog': { showNativeConfirm: async () => ({ action: 'confirm' }) },
    'nsh/desktop': { Application: { restart } },
    'nsh/updater': {
      installOnQuit,
      checkForPackage,
      checkForUpdate,
      downloadUpdate,
      installAndRestart,
      downloadPackage,
      restartToPackage,
      runningPackage: () => options.runningPackageVersion === null
        ? null
        : ({ version: options.runningPackageVersion ?? options.shellVersion ?? '0.4.0-beta.16', build: 16 }),
      shellInfo: () => ({ version: options.shellVersion ?? '0.4.0-beta.16', build: 16, nshVersion: '0.8.0', packages: true }),
    },
    './i18n': {
      language: () => 'zh-CN',
      t: (key: string, params?: Record<string, string>) => params ? `${key}:${JSON.stringify(params)}` : key,
    },
    './runtime': { native: nativeCall },
    './settings-about-release': {
      compareRelease: releaseMetadata.compareRelease,
      discoverPublicRelease,
      readReleaseNotes: (from: string, to: string, channel: releaseMetadata.ReleaseChannel) =>
        options.releaseFetch ? releaseMetadata.readReleaseNotes(from, to, channel, options.releaseFetch) : Promise.resolve(null),
      readPackageReleaseNotes: (from: string, to: string, channel: releaseMetadata.ReleaseChannel) =>
        options.releaseFetch ? releaseMetadata.readPackageReleaseNotes(from, to, channel, options.releaseFetch) : Promise.resolve(null),
    },
    './settings-about-update-view': {
      AboutUpdateSheet: (props: Record<string, () => unknown>) => {
        sheetPropReader = () => Object.fromEntries(Object.entries(props).map(([k, v]) => [k, typeof v === 'function' && k !== 'onClose' ? v() : v]));
        return { type: 'AboutUpdateSheet', props };
      },
    },
    './error-notice': {
      NativeToast: (props: { message: () => ToastMessage | null }) => {
        toastPropReader = () => props.message();
        reactive.effect(() => { toastState.set(props.message()); });
        return { type: 'NativeToast', props };
      },
    },
  };
  const kitOut = ts.transpileModule(readFileSync(path.join(root, 'kit/store.ts'), 'utf8'), { fileName: 'store.ts', compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText;
  const kitExports: Record<string, unknown> = {};
  vm.runInNewContext(kitOut, { exports: kitExports, require: (id: string) => { if (id === 'nsh') return modules.nsh; throw new Error(`Unexpected kit dep: ${id}`); } });
  modules['./kit'] = kitExports;
  const updaterOut = ts.transpileModule(readFileSync(path.join(root, 'desktop-host-update.ts'), 'utf8'), { fileName: 'desktop-host-update.ts', compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText;
  const updaterExports: Record<string, unknown> = {};
  vm.runInNewContext(updaterOut, { setTimeout, clearTimeout, exports: updaterExports, require: (id: string) => {
    if (!(id in modules)) throw new Error(`Unexpected updater dep: ${id}`);
    return modules[id];
  } });
  modules['./desktop-host-update'] = updaterExports;
  const lazyJsxProps: ts.TransformerFactory<ts.SourceFile> = context => file => {
    const visit: ts.Visitor = node => {
      if (ts.isJsxAttribute(node) && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
        const tag = node.parent.parent.tagName.getText();
        const name = node.name.getText();
        if ((tag === 'NativeToast' && name === 'message') || (tag === 'AboutUpdateSheet' && name !== 'onClose')) {
          return ts.factory.updateJsxAttribute(node, node.name, ts.factory.createJsxExpression(undefined,
            ts.factory.createArrowFunction(undefined, undefined, [], undefined, ts.factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken), node.initializer.expression)));
        }
      }
      return ts.visitEachChild(node, visit, context);
    };
    return ts.visitNode(file, visit) as ts.SourceFile;
  };
  const source = readFileSync(path.join(root, 'settings-client-update.tsx'), 'utf8');
  const transpiled = ts.transpileModule(source, {
    fileName: 'settings-client-update.tsx',
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'jsx',
      jsxFragmentFactory: 'Fragment',
    },
    transformers: { before: [lazyJsxProps] },
  }).outputText;
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(transpiled, {
    exports,
    jsx: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) =>
      typeof type === 'function' ? type({ ...(props ?? {}), children }) : { type, props: props ?? {}, children },
    Fragment: 'Fragment',
    require: (id: string) => {
      if (!(id in modules)) throw new Error(`Unexpected require: ${id}`);
      return modules[id];
    },
  });
  const mod = exports as typeof import('./settings-client-update');
  return {
    mod,
    reactive,
    nativeCall,
    checkForPackage,
    discoverPublicRelease,
    openUrl,
    downloadPackage,
    restartToPackage,
    downloadUpdate,
    installAndRestart,
    installOnQuit,
    restart,
    requestHostUpdate: (input: Record<string, unknown>) => updateRequest?.({ id: 'request', generation: 1, dispatchBy: Date.now() + 5_000, ...input }),
    getToast: () => toastPropReader?.() ?? null,
    getSheet: () => sheetPropReader?.() ?? null,
  };
}

test('Windows stages before restart and allows retry if the process never exits', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const env = loadReactiveClientUpdate({ desktop: true, windows: true, checkForPackage: async () => null,
      checkForUpdate: async () => ({ version: '0.4.0-beta.18', url: 'https://release.example.invalid/app', canInstall: true }) });
    const client = env.mod.createSettingsClientUpdate(() => true, () => {});
    await client.pressUpdate();
    client.updateNow();
    await ticks();
    const restarting = client.restart();
    await vi.advanceTimersByTimeAsync(15_000);
    await restarting;
    expect(env.installOnQuit).toHaveBeenCalledBefore(env.restart);
    expect(env.installAndRestart).not.toHaveBeenCalled();
    expect(client.phase()).toBe('ready');
    expect(client.canRestart()).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test('Windows refuses to restart if staging fails', async () => {
  const env = loadReactiveClientUpdate({ desktop: true, windows: true, checkForPackage: async () => null,
    checkForUpdate: async () => ({ version: '0.4.0-beta.18', url: 'https://release.example.invalid/app', canInstall: true }) });
  const client = env.mod.createSettingsClientUpdate(() => true, () => {});
  await client.pressUpdate();
  client.updateNow();
  await ticks();
  expect(client.phase()).toBe('ready');
  env.installOnQuit.mockRejectedValueOnce(new Error('stage failed'));
  await client.restart();
  expect(env.restart).not.toHaveBeenCalled();
  expect(env.installAndRestart).not.toHaveBeenCalled();
  expect(client.phase()).toBe('ready');
  expect(client.canRestart()).toBe(true);
});

test('remote installer checks preserve an already downloaded local desktop offer', async () => {
  const installer = { version: '0.4.0-beta.18', url: 'https://release.example.invalid/desktop.tar.gz', canInstall: true };
  const env = loadReactiveClientUpdate({ desktop: true, checkForPackage: async () => null, checkForUpdate: async () => ({ ...installer }) });
  const client = env.mod.createSettingsClientUpdate(() => true, () => {});
  await client.pressUpdate();
  client.updateNow();
  await ticks();
  expect(client.phase()).toBe('ready');
  const stop = env.mod.installDesktopHostUpdateObserver();
  await env.requestHostUpdate({ method: 'desktopUpdateInspect', channel: 'beta' });
  expect(env.nativeCall).toHaveBeenLastCalledWith('desktop.hostUpdate.reply', expect.objectContaining({
    ok: true, release: expect.objectContaining({ version: installer.version, kind: 'installer' }),
  }));
  await env.requestHostUpdate({ method: 'desktopUpdateDownload', channel: 'beta', operationId: 'operation', release: {
    version: '0.4.0-beta.17', kind: 'installer', artifact: installer.url, rollback: false,
  } });
  expect(env.nativeCall).toHaveBeenLastCalledWith('desktop.hostUpdate.reply', expect.objectContaining({ ok: false }));
  expect(env.downloadUpdate).toHaveBeenCalledTimes(1);
  await client.restart();
  expect(env.installAndRestart).toHaveBeenCalledTimes(1);
  stop();
});

test('remote Host offers a newer native installer even when its UI already runs that version by OTA', async () => {
  const installer = { version: '0.4.6-beta.8', url: 'https://release.example.invalid/desktop.tar.gz', canInstall: true, shell: true };
  const env = loadReactiveClientUpdate({ desktop: true, shellVersion: '0.4.6-beta.4', runningPackageVersion: '0.4.6-beta.8', checkForPackage: async () => null, checkForUpdate: async () => installer });
  const stop = env.mod.installDesktopHostUpdateObserver();
  await env.requestHostUpdate({ method: 'desktopUpdateInspect', channel: 'beta' });
  expect(env.nativeCall).toHaveBeenLastCalledWith('desktop.hostUpdate.reply', expect.objectContaining({
    ok: true, release: expect.objectContaining({ version: installer.version, kind: 'installer' }),
  }));
  await env.requestHostUpdate({ method: 'desktopUpdateDownload', channel: 'beta', operationId: 'operation', release: {
    version: installer.version, kind: 'installer', artifact: installer.url, rollback: false,
  } });
  expect(env.downloadUpdate).toHaveBeenCalledTimes(1);
  expect(env.nativeCall).toHaveBeenLastCalledWith('desktop.hostUpdate.reply', expect.objectContaining({ ok: true }));
  stop();
});

describe('settings-client-update restart & notification flow', () => {
  test('mobile OTA shows both skipped and target changelogs during download even when the signed feed has notes', async () => {
    const target = '## [0.4.0-beta.60] - 2026-12-10\n\n- 修复桌面新窗口画面重叠';
    const skipped = '## [0.4.0-beta.59] - 2026-12-10\n\n- /btw 回车直接打开侧聊';
    const installed = '## [0.4.0-beta.58] - 2026-12-10\n\n- 已安装';
    const url = 'https://raw.githubusercontent.com/yee94/yuri/refs/tags/nsh-beta/v0.4.0-beta.60/CHANGELOG.md';
    let resolveNotes!: (res: Awaited<ReturnType<releaseMetadata.ReleaseFetch>>) => void;
    let finishDownload!: () => void;
    const releaseFetch = vi.fn<releaseMetadata.ReleaseFetch>(async request => {
      if (request === 'https://raw.githubusercontent.com/yee94/yuri/v0.4.0-beta.60/CHANGELOG.md') {
        return { ok: false, json: async () => ({}), text: async () => '' };
      }
      if (request !== url) throw new Error('unexpected changelog URL');
      return new Promise(resolve => { resolveNotes = resolve; });
    });
    const env = loadReactiveClientUpdate({
      shellVersion: '0.4.0-beta.58',
      checkForPackage: async () => ({ version: '0.4.0-beta.60', build: 60, notes: target }),
      releaseFetch,
      download: () => new Promise<void>(resolve => { finishDownload = resolve; }),
    });
    env.mod.NativeClientUpdateNotice({ active: () => true, ready: () => true });
    await ticks();
    expect(releaseFetch).not.toHaveBeenCalled();

    env.getToast()!.action!.onPress();
    await ticks();
    expect(env.getSheet()?.busy).toBe(true);
    expect(env.getSheet()?.notes).toBe(target);
    expect(releaseFetch).toHaveBeenCalledWith(url, expect.anything());
    resolveNotes({ ok: true, json: async () => ({}), text: async () => [target, skipped, installed].join('\n\n') });
    await ticks();

    expect(env.getSheet()?.busy).toBe(true);
    expect(env.getSheet()?.notes).toBe(`${target}\n\n${skipped}`);
    finishDownload();
    await ticks();
    env.reactive.dispose();
  });

  test('finishing download while the half-sheet stays open suppresses toast and shows restart button in the sheet', async () => {
    let finishDownload!: () => void;
    const env = loadReactiveClientUpdate({
      runtimeReload: true,
      download: () => new Promise<void>(resolve => { finishDownload = resolve; }),
    });
    const active = env.reactive.signal(true);
    const ready = env.reactive.signal(true);
    env.mod.NativeClientUpdateNotice({ active, ready });
    await ticks();

    // Startup toast offers available update.
    expect(env.getToast()?.title).toBe('mobileUpdate.toast.available.title');
    // Tapping Update opens the half-sheet and starts downloading.
    env.getToast()!.action!.onPress();
    await ticks();
    expect(env.getToast()).toBeNull();
    expect(env.getSheet()?.open).toBe(true);
    expect(env.getSheet()?.busy).toBe(true);

    // Download completes while half-sheet is still open.
    finishDownload();
    await ticks();
    expect(env.getToast()).toBeNull();
    expect(env.getSheet()?.status).toBe('settings.nsh.about.clientUpdateReadyRestart');
    const action = env.getSheet()?.action as { label: string; testID: string; press(): void } | undefined;
    expect(action?.label).toBe('updateDialog.actions.restartToUpdate');
    expect(action?.testID).toBe('about-client-restart');

    // Tapping restart invokes native runtime.reload.
    action!.press();
    await ticks();
    expect(env.nativeCall).toHaveBeenCalledExactlyOnceWith('runtime.reload');
    env.reactive.dispose();
  });

  test('closing the half-sheet during download pops a ready notification with a restart button on completion', async () => {
    let finishDownload!: () => void;
    const env = loadReactiveClientUpdate({
      runtimeReload: true,
      download: () => new Promise<void>(resolve => { finishDownload = resolve; }),
    });
    const active = env.reactive.signal(true);
    const ready = env.reactive.signal(true);
    env.mod.NativeClientUpdateNotice({ active, ready });
    await ticks();

    env.getToast()!.action!.onPress();
    await ticks();
    expect(env.getSheet()?.open).toBe(true);

    // User closes the half-sheet while download is still running.
    (env.getSheet()!.onClose as () => void)();
    await ticks();
    expect(env.getSheet()?.open).toBe(false);

    // Download completes outside the half-sheet -> ready toast appears with restart button.
    finishDownload();
    await ticks();
    const toast = env.getToast();
    expect(toast?.kind).toBe('success');
    expect(toast?.title).toBe('settings.nsh.about.clientUpdateReadyTitle');
    expect(toast?.description).toBe('settings.nsh.about.clientUpdateReadyDescription:{"version":"0.4.0-beta.17"}');
    expect(toast?.action?.label).toBe('updateDialog.actions.restartToUpdate');
    expect(toast?.dismiss?.label).toBe('updateDialog.actions.later');

    // Clicking restart from the toast calls native runtime.reload.
    toast!.action!.onPress();
    await ticks();
    expect(env.nativeCall).toHaveBeenCalledExactlyOnceWith('runtime.reload');
    env.reactive.dispose();
  });

  test('failed native reload rolls back to ready with manual reopen copy and Updated button', async () => {
    const env = loadReactiveClientUpdate({
      runtimeReload: true,
      reload: async () => { throw new Error('reload_unavailable'); },
    });
    const active = env.reactive.signal(true);
    const ready = env.reactive.signal(true);
    env.mod.NativeClientUpdateNotice({ active, ready });
    await ticks();

    env.getToast()!.action!.onPress();
    await ticks();
    const restartAction = env.getSheet()?.action as { label: string; testID: string; press(): void };
    expect(restartAction.testID).toBe('about-client-restart');

    restartAction.press();
    await ticks();
    expect(env.getSheet()?.status).toBe('settings.nsh.about.clientUpdateReady');
    const fallbackAction = env.getSheet()?.action as { label: string; testID: string; press(): void };
    expect(fallbackAction.label).toBe('settings.nsh.about.clientUpdated');
    expect(fallbackAction.testID).toBe('about-client-done');
    env.reactive.dispose();
  });

  test('older shells without runtimeReload param show Updated button and manual reopen guidance without calling runtime.reload', async () => {
    let finishDownload!: () => void;
    const env = loadReactiveClientUpdate({
      runtimeReload: false,
      download: () => new Promise<void>(resolve => { finishDownload = resolve; }),
    });
    const active = env.reactive.signal(true);
    const ready = env.reactive.signal(true);
    env.mod.NativeClientUpdateNotice({ active, ready });
    await ticks();

    env.getToast()!.action!.onPress();
    await ticks();
    (env.getSheet()!.onClose as () => void)();
    await ticks();

    finishDownload();
    await ticks();
    const toast = env.getToast();
    expect(toast?.title).toBe('settings.nsh.about.clientUpdateReadyTitle');
    expect(toast?.description).toBe('settings.nsh.about.clientUpdateReady');
    expect(toast?.action?.label).toBe('settings.nsh.about.clientUpdated');
    toast!.action!.onPress();
    await ticks();
    expect(env.nativeCall).not.toHaveBeenCalled();
    env.reactive.dispose();
  });

  test('download started in About page notifies via root notice after leaving About page, and reopening sheet dismisses the toast', async () => {
    let finishDownload!: () => void;
    const env = loadReactiveClientUpdate({
      runtimeReload: true,
      download: () => new Promise<void>(resolve => { finishDownload = resolve; }),
    });
    const rootActive = env.reactive.signal(true);
    const rootReady = env.reactive.signal(true);
    const aboutActive = env.reactive.signal(true);
    env.mod.NativeClientUpdateNotice({ active: rootActive, ready: rootReady });
    const about = env.mod.createSettingsClientUpdate(aboutActive, () => {});
    about.dialog();
    await ticks();

    // Open update sheet from About and start download.
    await about.pressUpdate();
    await ticks();
    const confirmAction = env.getSheet()?.action as { testID: string; press(): void };
    expect(confirmAction?.testID).toBe('about-client-confirm');
    confirmAction.press();
    await ticks();

    // User navigates away from About while download is running.
    aboutActive.set(false);
    await ticks();

    finishDownload();
    await ticks();
    expect(env.getToast()?.title).toBe('settings.nsh.about.clientUpdateReadyTitle');
    expect(env.getToast()?.action?.label).toBe('updateDialog.actions.restartToUpdate');

    // Returning to About and reopening the sheet clears the floating toast.
    aboutActive.set(true);
    await ticks();
    expect(about.actionLabel()).toBe('updateDialog.actions.restartToUpdate');
    env.reactive.dispose();
  });

  test('native shell capability and handlers are wired in nsh.json, iOS main.swift, and Android MainActivity.java', () => {
    const manifest = JSON.parse(readFileSync(path.join(root, 'nsh.json'), 'utf8')) as { capabilities: { host: string[] } };
    expect(manifest.capabilities.host).toContain('runtime.reload');

    const swift = readFileSync(path.join(root, 'ios/main.swift'), 'utf8');
    expect(swift).toContain('surface.params["runtimeReload"] = true');
    expect(swift).toContain('surface.handle("runtime.reload")');
    expect(swift).toContain('self.dismiss(animated: false, completion: finish)');

    const java = readFileSync(path.join(root, 'android/src/com/yee94/yuri/nsh/MainActivity.java'), 'utf8');
    expect(java).toContain('"runtimeReload", true');
    expect(java).toContain('nsh.handle("runtime.reload"');
    expect(java).toContain('recreate();');
  });

  test('mounts client update dialog as a JSX component rather than a reactive expression inside a fragment', () => {
    const clientUpdateSource = readFileSync(path.join(root, 'settings-client-update.tsx'), 'utf8');
    const aboutSource = readFileSync(path.join(root, 'settings-about.tsx'), 'utf8');
    expect(clientUpdateSource).not.toContain('{client.dialog()}');
    expect(aboutSource).not.toContain('{client.dialog()}');
    expect(clientUpdateSource).toContain('<ClientDialog />');
    expect(aboutSource).toContain('<ClientDialog />');
  });

  test('desktop client uses updaterChannels beta feed URL and restartToPackage without runtimeReload', async () => {
    const betaFeed = 'https://updates.example.com/nsh-ota/desktop/1/beta/latest.json';
    const env = loadReactiveClientUpdate({
      runtimeReload: false,
      desktop: true,
      updaterChannels: { beta: betaFeed },
    });
    const active = env.reactive.signal(true);
    const client = env.mod.createSettingsClientUpdate(active, () => {});
    client.dialog();
    await ticks();

    await client.pressUpdate();
    await ticks();
    expect(env.checkForPackage).toHaveBeenCalledWith({ url: betaFeed, locale: 'zh-CN' });
    expect(env.getSheet()?.open).toBe(true);
    expect(client.canRestart()).toBe(true);

    client.updateNow();
    await ticks();
    expect(client.phase()).toBe('ready');

    await client.restart();
    await ticks();
    expect(env.restartToPackage).toHaveBeenCalledTimes(1);
    expect(env.nativeCall).not.toHaveBeenCalled();
    env.reactive.dispose();
  });

  test('android direct-APK update downloads in-app, invokes installAndRestart, and stays retryable on cancel or permission denial', async () => {
    let failPermission = true;
    const notices: ToastMessage[] = [];
    const env = loadReactiveClientUpdate({
      os: 'android',
      runtimeReload: true,
      checkForPackage: async () => null,
      checkForUpdate: async () => ({
        version: '0.4.7-beta.12',
        url: 'https://github.com/yee94/yuri/releases/download/v0.4.7-beta.12/YuriNative-0.4.7-beta.12-android-arm64.apk',
        notes: 'Android APK update',
        canInstall: true,
        shell: true,
      }),
      installAndRestart: async () => {
        if (failPermission) {
          const err = new Error('install permission was not granted') as Error & { code?: string };
          err.code = 'ERR_NSH_UPDATE_PERMISSION_REQUIRED';
          throw err;
        }
      },
    });
    const active = env.reactive.signal(true);
    const client = env.mod.createSettingsClientUpdate(active, msg => notices.push(msg));
    client.dialog();
    await ticks();

    await client.pressUpdate();
    await ticks();
    expect(client.offer()).toMatchObject({ kind: 'installer', update: { version: '0.4.7-beta.12', canInstall: true } });
    expect(client.canRestart()).toBe(true);

    // Download APK in-app (never opens external browser URL).
    client.updateNow();
    await ticks();
    expect(env.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(env.openUrl).not.toHaveBeenCalled();
    expect(client.phase()).toBe('ready');
    expect(client.actionLabel()).toBe('updateDialog.actions.updateNow');

    // Permission denied keeps ready state and allows retrying without re-downloading.
    await client.restart();
    await ticks();
    expect(env.installAndRestart).toHaveBeenCalledTimes(1);
    expect(env.nativeCall).not.toHaveBeenCalled();
    expect(client.phase()).toBe('ready');
    expect(client.canRestart()).toBe(true);
    expect(notices.at(-1)?.kind).toBe('error');

    // Granting permission opens Android's system package installer and resolves cleanly back to ready.
    failPermission = false;
    await client.restart();
    await ticks();
    expect(env.installAndRestart).toHaveBeenCalledTimes(2);
    expect(env.nativeCall).not.toHaveBeenCalled();
    expect(client.phase()).toBe('ready');
    expect(client.canRestart()).toBe(true);
    env.reactive.dispose();
  });

  test('a menu check request runs once, only on the About client, and reports the result', async () => {
    const notifications: ToastMessage[] = [];
    const env = loadReactiveClientUpdate({ desktop: true, checkForPackage: async () => null });
    const active = env.reactive.signal(true);
    env.mod.createSettingsClientUpdate(active, () => {});
    env.mod.createSettingsClientUpdate(active, msg => notifications.push(msg), false, true);
    await ticks();
    expect(env.checkForPackage).not.toHaveBeenCalled();

    env.mod.requestClientUpdateCheck();
    await ticks();
    expect(env.checkForPackage).toHaveBeenCalledTimes(1);
    expect(notifications).toEqual([{ kind: 'success', title: 'settings.yuri.about.toast.latestVersion' }]);
    env.reactive.dispose();
  });

  test.each([false, true])('desktop installs a full update in-app even when the OTA check fails (%s)', async packageCheckFailed => {
    const env = loadReactiveClientUpdate({
      runtimeReload: false,
      desktop: true,
      checkForPackage: async () => {
        if (packageCheckFailed) throw new Error('Package check failed');
        return null;
      },
      checkForUpdate: async () => ({ version: '0.5.0', url: 'https://updates.example.com/yuri.zip', canInstall: true, shell: true }),
    });
    const active = env.reactive.signal(true);
    const client = env.mod.createSettingsClientUpdate(active, () => {});
    client.dialog();
    await ticks();

    await client.pressUpdate();
    await ticks();
    expect(client.offer()).toMatchObject({ kind: 'installer', update: { canInstall: true } });

    client.updateNow();
    await ticks();
    expect(env.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(env.downloadPackage).not.toHaveBeenCalled();
    expect(env.openUrl).not.toHaveBeenCalled();
    expect(client.phase()).toBe('ready');

    await client.restart();
    await ticks();
    expect(env.installAndRestart).toHaveBeenCalledTimes(1);
    expect(env.restartToPackage).not.toHaveBeenCalled();
    env.reactive.dispose();
  });

  test.each(['missing-feed', 'link-only'] as const)('desktop never offers a browser update for %s', async scenario => {
    const notifications: ToastMessage[] = [];
    const env = loadReactiveClientUpdate({
      desktop: true,
      checkForPackage: async () => {
        if (scenario === 'missing-feed') throw new Error('HTTP 404');
        return null;
      },
      checkForUpdate: async () => {
        if (scenario === 'missing-feed') throw new Error('HTTP 404');
        return { version: '0.4.0-beta.44', url: 'https://example.com/release', canInstall: false, shell: true };
      },
      discoverPublicRelease: async () => ({ version: '0.4.0-beta.44', notes: null }),
    });
    const client = env.mod.createSettingsClientUpdate(() => true, msg => notifications.push(msg));
    client.dialog();
    await client.pressUpdate();
    expect(client.phase()).toBe('checkFailed');
    expect(client.offer()).toBeNull();
    expect(notifications).toContainEqual({ kind: 'error', title: 'settings.yuri.about.toast.checkFailed' });
    expect(env.discoverPublicRelease).not.toHaveBeenCalled();
    expect(env.openUrl).not.toHaveBeenCalled();
    env.reactive.dispose();
  });

  test.each([
    { os: 'ios' as const, expectedUrl: 'https://testflight.apple.com/join/rT1dvHjm' },
    { os: 'android' as const, expectedUrl: 'https://github.com/yee94/yuri/releases/tag/v0.4.0-beta.44' },
  ])('mobile ($os) opens the platform installer page when the signed epoch feed fails and a newer release exists', async ({ os, expectedUrl }) => {
    const notifications: ToastMessage[] = [];
    const env = loadReactiveClientUpdate({
      os,
      checkForPackage: async () => { throw new Error('HTTP 404'); },
      discoverPublicRelease: async () => ({ version: '0.4.0-beta.44', notes: '## [0.4.0-beta.44]\n- Notes' }),
    });
    const active = env.reactive.signal(true);
    const client = env.mod.createSettingsClientUpdate(active, msg => notifications.push(msg));
    client.dialog();
    await ticks();

    await client.pressUpdate();
    await ticks();
    expect(env.discoverPublicRelease).toHaveBeenCalledWith('0.4.0-beta.16', 'beta');
    expect(client.phase()).toBe('idle');
    expect(client.offer()).toMatchObject({
      kind: 'installer',
      update: {
        version: '0.4.0-beta.44',
        url: expectedUrl,
        canInstall: false,
      },
    });
    expect(notifications).toEqual([]);

    // Confirming opens TestFlight on iOS or the GitHub Release page on Android and never attempts unsigned OTA download.
    await client.pressUpdate();
    await ticks();
    const action = env.getSheet()?.action as { press(): void };
    action.press();
    await ticks();
    expect(env.openUrl).toHaveBeenCalledExactlyOnceWith(expectedUrl);
    expect(env.downloadPackage).not.toHaveBeenCalled();
    env.reactive.dispose();
  });

  test('iOS prefers the signed TestFlight installer offer over public fallback when package check fails', async () => {
    const testflightUrl = 'https://testflight.apple.com/join/rT1dvHjm';
    const env = loadReactiveClientUpdate({
      os: 'ios',
      checkForPackage: async () => { throw new Error('package_unavailable'); },
      checkForUpdate: async () => ({ version: '0.4.7-beta.13', url: testflightUrl, notes: 'Native update', canInstall: false, shell: true }),
      discoverPublicRelease: async () => ({ version: '0.4.7-beta.13', notes: 'Fallback notes' }),
    });
    const active = env.reactive.signal(true);
    const client = env.mod.createSettingsClientUpdate(active, () => {});
    client.dialog();
    await ticks();

    await client.pressUpdate();
    await ticks();
    expect(env.discoverPublicRelease).not.toHaveBeenCalled();
    expect(client.offer()).toMatchObject({
      kind: 'installer',
      update: { version: '0.4.7-beta.13', url: testflightUrl, canInstall: false },
    });

    await client.pressUpdate();
    await ticks();
    (env.getSheet()?.action as { press(): void }).press();
    await ticks();
    expect(env.openUrl).toHaveBeenCalledExactlyOnceWith(testflightUrl);
    env.reactive.dispose();
  });

  test('mobile restarted into an OTA package does not offer the same version again as an app install', async () => {
    const env = loadReactiveClientUpdate({
      checkForPackage: async () => null,
      checkForUpdate: async () => ({ version: '0.4.0-beta.16', url: 'https://example.com/install', canInstall: false, shell: true }),
    });
    const active = env.reactive.signal(true);
    const ready = env.reactive.signal(true);
    env.mod.NativeClientUpdateNotice({ active, ready });
    const client = env.mod.createSettingsClientUpdate(active, () => {});
    await ticks();

    expect(client.offer()).toBeNull();
    expect(client.phase()).toBe('current');
    expect(env.getToast()).toBeNull();
    env.reactive.dispose();
  });

  test.each(['0.4.0-beta.66', '0.4.0'])('mobile running a beta OTA package still offers a newer same-core native installer (%s) even when NSH flags shell: true', async offeredVersion => {
    const installUrl = `https://github.com/yee94/yuri/releases/tag/v${offeredVersion}`;
    const notifications: ToastMessage[] = [];
    const env = loadReactiveClientUpdate({
      shellVersion: '0.4.0-beta.58',
      runningPackageVersion: '0.4.0-beta.60',
      checkForPackage: async () => null,
      checkForUpdate: async () => ({ version: offeredVersion, url: installUrl, canInstall: false, shell: true }),
    });
    const active = env.reactive.signal(true);
    const client = env.mod.createSettingsClientUpdate(active, msg => notifications.push(msg));
    client.dialog();
    await ticks();

    await client.pressUpdate();
    await ticks();
    expect(client.phase()).toBe('idle');
    expect(client.offer()).toEqual({
      kind: 'installer',
      update: { version: offeredVersion, url: installUrl, canInstall: false, shell: true },
    });
    expect(notifications).toEqual([]);

    await client.pressUpdate();
    await ticks();
    const action = env.getSheet()?.action as { press(): void };
    action.press();
    await ticks();
    expect(env.openUrl).toHaveBeenCalledExactlyOnceWith(installUrl);
    expect(env.downloadPackage).not.toHaveBeenCalled();
    env.reactive.dispose();
  });

  test('mobile running a newer beta OTA package ignores an older installer flagged shell: true', async () => {
    const notifications: ToastMessage[] = [];
    const env = loadReactiveClientUpdate({
      shellVersion: '0.4.0-beta.58',
      runningPackageVersion: '0.4.0-beta.66',
      checkForPackage: async () => null,
      checkForUpdate: async () => ({ version: '0.4.0-beta.65', url: 'https://example.com/install', canInstall: false, shell: true }),
    });
    const active = env.reactive.signal(true);
    const client = env.mod.createSettingsClientUpdate(active, msg => notifications.push(msg));
    await ticks();

    await client.pressUpdate();
    await ticks();
    expect(client.offer()).toBeNull();
    expect(client.phase()).toBe('current');
    expect(notifications).toEqual([{ kind: 'success', title: 'settings.yuri.about.toast.latestVersion' }]);
    env.reactive.dispose();
  });

  test('desktop that already runs the OTA package of a release does not re-download the same version as an installer', async () => {
    const env = loadReactiveClientUpdate({
      runtimeReload: false,
      desktop: true,
      shellVersion: '0.4.3-beta.16',
      runningPackageVersion: '0.4.3-beta.17',
      checkForPackage: async () => null,
      checkForUpdate: async () => ({ version: '0.4.3-beta.17', url: 'https://updates.example.com/yuri.zip', canInstall: true, shell: true }),
    });
    const active = env.reactive.signal(true);
    const ready = env.reactive.signal(true);
    env.mod.NativeClientUpdateNotice({ active, ready });
    await ticks();

    expect(env.mod.hasClientUpdateOffer()).toBe(false);
    expect(env.downloadUpdate).not.toHaveBeenCalled();
    expect(env.downloadPackage).not.toHaveBeenCalled();
    env.reactive.dispose();
  });

  test('the task center retries only the current failed offer through the existing download owner', async () => {
    let attempts = 0;
    const env = loadReactiveClientUpdate({ desktop: true, shellVersion: '0.4.0',
      checkForPackage: async () => ({ version: '0.4.1', build: 17, notes: 'Notes' }),
      download: async () => { if (++attempts === 1) throw new Error('offline'); },
    });
    env.mod.NativeClientUpdateNotice({ active: () => true, ready: () => true });
    await ticks();
    expect(env.mod.clientDownloadSnapshot()).toMatchObject({ phase: 'downloadFailed', version: '0.4.1', retry: true });
    expect(env.mod.retryClientDownload('0.4.2')).toBe(false);
    expect(env.mod.retryClientDownload('0.4.1')).toBe(true);
    expect(env.mod.retryClientDownload('0.4.1')).toBe(false);
    await ticks();
    expect(env.mod.clientDownloadSnapshot()?.phase).toBe('ready');
    expect(attempts).toBe(2);
    env.reactive.dispose();
  });

  test('desktop silently auto-downloads OTA updates on both beta and stable channels without popping toasts, tracking progress to ready', async () => {
    for (const shellVersion of ['0.4.0-beta.16', '0.4.0']) {
      let emitProgress!: (p: { received: number; total?: number }) => void;
      let finishDownload!: () => void;
      const env = loadReactiveClientUpdate({
        runtimeReload: false,
        desktop: true,
        shellVersion,
        checkForPackage: async () => ({ version: shellVersion.includes('-beta.') ? '0.4.0-beta.17' : '0.4.1', build: 17, notes: 'Notes' }),
        download: onProgress => new Promise<void>(resolve => {
          emitProgress = p => onProgress?.(p);
          finishDownload = resolve;
        }),
      });
      const active = env.reactive.signal(true);
      const ready = env.reactive.signal(true);
      expect(env.mod.hasClientUpdateOffer()).toBe(false);
      env.mod.NativeClientUpdateNotice({ active, ready });
      const sidebarClient = env.mod.createSettingsClientUpdate(active, () => {});
      await ticks();

      expect(env.mod.hasClientUpdateOffer()).toBe(true);
      expect(env.downloadPackage).toHaveBeenCalledTimes(1);
      expect(sidebarClient.phase()).toBe('downloading');
      expect(sidebarClient.progress()).toBeUndefined();
      expect(env.getToast()).toBeNull();

      emitProgress({ received: 42, total: 100 });
      await ticks();
      expect(sidebarClient.progress()).toBe(42);
      expect(sidebarClient.actionLabel()).toBe('updateDialog.status.downloading 42%');

      finishDownload();
      await ticks();
      expect(sidebarClient.phase()).toBe('ready');
      expect(env.getToast()).toBeNull();

      await sidebarClient.restart();
      await ticks();
      expect(env.restartToPackage).toHaveBeenCalledTimes(1);
      env.reactive.dispose();
    }
  });

  test('desktop silently auto-downloads installable full installer updates in background and installs on restart', async () => {
    let finishDownload!: () => void;
    const env = loadReactiveClientUpdate({
      runtimeReload: false,
      desktop: true,
      shellVersion: '0.4.0',
      checkForPackage: async () => null,
      checkForUpdate: async () => ({ version: '0.5.0', url: 'https://updates.example.com/yuri.zip', canInstall: true, shell: true }),
      downloadUpdate: onProgress => new Promise<void>(resolve => {
        onProgress?.({ received: 60, total: 100 });
        finishDownload = resolve;
      }),
    });
    const active = env.reactive.signal(true);
    const ready = env.reactive.signal(true);
    env.mod.NativeClientUpdateNotice({ active, ready });
    const sidebarClient = env.mod.createSettingsClientUpdate(active, () => {});
    await ticks();

    expect(env.mod.hasClientUpdateOffer()).toBe(true);
    expect(env.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(env.downloadPackage).not.toHaveBeenCalled();
    expect(env.openUrl).not.toHaveBeenCalled();
    expect(env.getToast()).toBeNull();
    expect(sidebarClient.phase()).toBe('downloading');
    expect(sidebarClient.progress()).toBe(60);

    finishDownload();
    await ticks();
    expect(sidebarClient.phase()).toBe('ready');
    expect(env.getToast()).toBeNull();

    await sidebarClient.restart();
    await ticks();
    expect(env.installAndRestart).toHaveBeenCalledTimes(1);
    expect(env.restartToPackage).not.toHaveBeenCalled();
    env.reactive.dispose();
  });

  test('desktop reports a failed check instead of offering a browser download when the signed feed fails', async () => {
    const env = loadReactiveClientUpdate({
      runtimeReload: false,
      desktop: true,
      checkForPackage: async () => { throw new Error('HTTP 404'); },
      discoverPublicRelease: async () => ({ version: '0.4.0-beta.44', notes: 'Notes' }),
    });
    const active = env.reactive.signal(true);
    const ready = env.reactive.signal(true);
    env.mod.NativeClientUpdateNotice({ active, ready });
    const sidebarClient = env.mod.createSettingsClientUpdate(active, () => {});
    await ticks();

    expect(env.mod.hasClientUpdateOffer()).toBe(false);
    expect(sidebarClient.phase()).toBe('checkFailed');
    expect(env.downloadPackage).not.toHaveBeenCalled();
    expect(env.downloadUpdate).not.toHaveBeenCalled();
    expect(env.openUrl).not.toHaveBeenCalled();
    expect(env.getToast()).toBeNull();
    env.reactive.dispose();
  });

  test('still reports checkFailed when both signed updater feed and public release fallback fail or find no newer release', async () => {
    const notifications: ToastMessage[] = [];
    const env = loadReactiveClientUpdate({
      checkForPackage: async () => { throw new Error('network_error'); },
      discoverPublicRelease: async () => null,
    });
    const active = env.reactive.signal(true);
    const client = env.mod.createSettingsClientUpdate(active, msg => notifications.push(msg));
    await ticks();

    await client.pressUpdate();
    await ticks();
    expect(client.phase()).toBe('checkFailed');
    expect(client.offer()).toBeNull();
    expect(notifications.at(-1)?.kind).toBe('error');
    env.reactive.dispose();
  });
});

describe('settings-about-update-view desktop Liquid Glass sheet', () => {
  type VNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };

  function loadUpdateView(desktop: boolean) {
    const source = readFileSync(path.join(root, 'settings-about-update-view.tsx'), 'utf8');
    const js = ts.transpileModule(source, {
      fileName: 'settings-about-update-view.tsx',
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.React,
        jsxFactory: '__h',
        jsxFragmentFactory: '__F',
      },
    }).outputText;

    const __h = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => {
      const p = props ?? {};
      if (type === 'If') {
        const cond = typeof p.when === 'function' ? (p.when as () => unknown)() : p.when;
        if (cond) {
          const resolved = children.flatMap(child => (typeof child === 'function' ? [(child as (v: () => unknown) => unknown)(() => cond)] : [child]));
          return { type: '__F', props: {}, children: resolved };
        }
        const fallback = typeof p.else === 'function' ? (p.else as () => unknown)() : p.else;
        return { type: '__F', props: {}, children: fallback ? [fallback] : [] };
      }
      if (type === 'Each') {
        const list = (Array.isArray(p.of) ? p.of : []) as unknown[];
        const render = children[0] as ((item: () => unknown, index: () => number) => unknown) | undefined;
        return { type: '__F', props: {}, children: render ? list.map((item, idx) => render(() => item, () => idx)) : [] };
      }
      if (typeof type === 'function') {
        return (type as (props: Record<string, unknown>) => VNode)({ ...p, children });
      }
      return { type, props: p, children };
    };

    const mods: Record<string, Record<string, unknown>> = {
      nsh: { openUrl: vi.fn(async () => ({ opened: true })), platform: { os: desktop ? 'macos' : 'ios', desktop }, Scroll: 'Scroll', Text: 'Text', View: 'View' },
      'nsh/base': { Button: 'Button', Progress: 'Progress', TextView: 'TextView' },
      './branding': { YuriMark: 'YuriMark' },
      './desktop-illustrations': { DesktopFilePreviewError: 'DesktopFilePreviewError' },
      './Icon': { Icon: 'Icon' },
      './i18n': { t: (key: string) => key },
      './native-sheet': { NativeSheet: 'NativeSheet' },
      './desktop-motion': {
        DESKTOP_CLOSE_ACTIVE_STYLE: { opacity: 0.7 },
        DesktopSpinner: 'DesktopSpinner',
        desktopCloseButtonHoverStyle: () => ({}),
        desktopSpringTransition: () => ({}),
      },
      './desktop-theme': {
        DESKTOP_BUTTON_ACTIVE_STYLE: { opacity: 0.8 },
        desktopButtonHoverStyle: () => ({}),
        desktopButtonStyle: () => ({}),
        desktopColorWithAlpha: (color: string, alpha: number) => `${color}@${alpha}`,
        desktopGlassDividerColor: () => 'rgba(255,255,255,0.06)',
        desktopGlassInsetFill: () => 'rgba(255,255,255,0.065)',
        desktopIconButtonStyle: () => ({}),
        desktopPalette: () => ({
          dark: true,
          foreground: '#DEDEDE',
          mutedForeground: '#848484',
          primary: '#0072C3',
          success: '#198038',
          warning: '#F1C21B',
          error: '#DA1E28',
        }),
      },
      './settings-controls': {
        SettingsActionButton: 'SettingsActionButton',
        SettingsEditorSheetHeader: 'SettingsEditorSheetHeader',
        SettingsErrorToast: 'SettingsErrorToast',
        SettingsGroup: 'SettingsGroup',
        SettingsRow: 'SettingsRow',
        SettingsSpinner: 'SettingsSpinner',
        settingsActionCompact: '',
        settingsCanvasStyle: () => ({ backgroundColor: '#121212' }),
        settingsPageContent: () => ({}),
        settingsPalette: () => ({ label: '#DEDEDE' }),
        settingsType: () => ({}),
      },
    };

    const exportsObj: Record<string, unknown> = {};
    const sandbox = {
      exports: exportsObj,
      module: { exports: exportsObj },
      require: (id: string) => {
        if (id in mods) return mods[id];
        throw new Error(`Unexpected require: ${id}`);
      },
      __h,
      __F: '__F',
      If: 'If',
      Each: 'Each',
    };
    vm.runInNewContext(js, sandbox, { filename: 'settings-about-update-view.tsx' });
    return exportsObj as {
      AboutUpdateSheet: (props: Record<string, unknown>) => VNode;
      parseUpdateChangelogSections: (markdown: string) => Array<{ version: string; date: string; content: string }>;
    };
  }

  function walkNodes(node: unknown, out: VNode[] = []): VNode[] {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const item of node) walkNodes(item, out);
      return out;
    }
    const v = node as VNode;
    out.push(v);
    if (Array.isArray(v.children)) {
      for (const child of v.children) walkNodes(child, out);
    }
    return out;
  }

  test('parses Keep-a-Changelog release sections and falls back to empty array for unstructured markdown', () => {
    const { parseUpdateChangelogSections } = loadUpdateView(true);
    const sections = parseUpdateChangelogSections([
      '## [0.4.0-beta.18] - 2026-12-09',
      '- Liquid Glass modal',
      '',
      '## [0.4.0-beta.17] - 2026-12-07',
      '- Scheduled tasks inspector',
    ].join('\n'));
    expect(sections).toEqual([
      { version: '0.4.0-beta.18', date: '2026-12-09', content: '- Liquid Glass modal' },
      { version: '0.4.0-beta.17', date: '2026-12-07', content: '- Scheduled tasks inspector' },
    ]);
    expect(parseUpdateChangelogSections('- Plain release bullet')).toEqual([]);
  });

  test('renders desktop Liquid Glass hero, structured changelog, pinned progress dock, and preserves mobile layout', () => {
    const desktopView = loadUpdateView(true);
    const desktopTree = walkNodes(desktopView.AboutUpdateSheet({
      open: true,
      title: 'Update Available',
      onClose: vi.fn(),
      currentVersion: '0.4.0-beta.17',
      version: '0.4.0-beta.18',
      notes: '## [0.4.0-beta.18] - 2026-12-09\n- Liquid Glass update sheet',
      status: 'Downloading...',
      progress: 64,
      busy: true,
      progressID: 'about-client-progress',
      action: { label: 'Restart to Update', testID: 'about-client-restart', press: vi.fn() },
    }));

    const sheet = desktopTree.find(n => n.type === 'NativeSheet');
    expect(sheet?.props.popupStyle).toBeUndefined();
    expect(desktopTree.some(n => n.type === 'YuriMark')).toBe(true);
    expect(desktopTree.some(n => n.type === 'SettingsGroup')).toBe(false);
    expect(desktopTree.find(n => n.props.testID === 'about-client-progress-changelog')).toBeDefined();
    expect(desktopTree.find(n => n.props.testID === 'about-client-progress-close')).toBeDefined();
    expect(desktopTree.find(n => n.props.testID === 'about-client-progress-later')).toBeDefined();
    expect(desktopTree.find(n => n.props.testID === 'about-client-restart')).toBeDefined();
    const progress = desktopTree.find(n => n.type === 'Progress');
    expect(progress?.props.testID).toBe('about-client-progress');
    expect(progress?.props.value).toBe(64);
    expect(desktopTree.some(n => n.type === 'Text' && n.children.includes('64%'))).toBe(true);
    expect(desktopTree.some(n => n.type === 'Text' && n.children.includes('v0.4.0-beta.18'))).toBe(true);

    const mobileView = loadUpdateView(false);
    const mobileTree = walkNodes(mobileView.AboutUpdateSheet({
      open: true,
      title: 'Update Available',
      onClose: vi.fn(),
      currentVersion: '0.4.0-beta.17',
      version: '0.4.0-beta.18',
      notes: '- Mobile notes',
      progressID: 'about-client-progress',
    }));
    expect(mobileTree.some(n => n.type === 'SettingsEditorSheetHeader')).toBe(true);
    expect(mobileTree.some(n => n.type === 'SettingsGroup')).toBe(true);
    expect(mobileTree.some(n => n.type === 'YuriMark')).toBe(false);
  });

  test.each([true, false])('shows one illustrated failure in place of status and release notes (desktop=%s)', desktop => {
    const message = 'Update failed';
    const tree = walkNodes(loadUpdateView(desktop).AboutUpdateSheet({
      open: true, title: 'Update Host', onClose: vi.fn(), progressID: 'about-host-progress',
      status: message, error: message, notes: 'Old changelog',
      action: { label: 'Retry', testID: 'about-host-retry', press: vi.fn() },
    }));
    expect(tree.filter(node => node.props.title === message || node.children.includes(message))).toHaveLength(1);
    expect(tree.find(node => node.props.testID === 'about-host-progress-error')?.props.artworkTestID).toBe('about-host-progress-error-artwork');
    expect(tree.some(node => node.type === 'TextView')).toBe(false);
    expect(tree.some(node => node.props.testID === 'about-host-retry')).toBe(true);
  });
});
