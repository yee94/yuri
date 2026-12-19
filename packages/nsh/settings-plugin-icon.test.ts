import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';

const root = path.dirname(fileURLToPath(import.meta.url));

type Node = {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
};

function resolveValue<T>(value: T | (() => T)): T {
  return typeof value === 'function' ? (value as () => T)() : value;
}

function collectNodes(node: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
    return out;
  }
  if (!node || typeof node !== 'object' || !('type' in node)) return out;
  const current = node as Node;
  if (current.type === 'If') {
    const when = resolveValue(current.props.when);
    if (when) {
      for (const child of current.children) {
        collectNodes(typeof child === 'function' ? (child as (v: () => unknown) => unknown)(() => when) : child, out);
      }
    } else if (current.props.else !== undefined) {
      const fallback = current.props.else;
      collectNodes(typeof fallback === 'function' ? (fallback as () => unknown)() : fallback, out);
    }
    return out;
  }
  if (current.type === 'Each') {
    const list = (resolveValue(current.props.of) as unknown[] | undefined) ?? [];
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      for (const child of current.children) {
        collectNodes(typeof child === 'function' ? (child as (v: () => unknown, idx: () => number) => unknown)(() => item, () => i) : child, out);
      }
    }
    return out;
  }
  out.push(current);
  for (const child of current.children) {
    collectNodes(typeof child === 'function' ? (child as () => unknown)() : child, out);
  }
  return out;
}

function loadSettingsControls(opts: { os: 'macos' | 'ios' | 'android' | 'windows'; desktop: boolean; dark?: boolean; version?: string; androidHeaderInset?: number; safeBottom?: number }) {
  const dark = opts.dark ?? true;
  const platformObj = { os: opts.os, desktop: opts.desktop, version: opts.version ?? '26' };
  const signal = <T,>(initial: T) => {
    let value = initial;
    const read = () => value;
    read.set = (next: T) => { value = next; };
    return read;
  };
  const jsx = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Node => ({
    type,
    props: props ?? {},
    children,
  });

  const themeSource = ts.transpileModule(readFileSync(path.join(root, 'desktop-theme.ts'), 'utf8'), {
    fileName: 'desktop-theme.ts',
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const navSource = ts.transpileModule(readFileSync(path.join(root, 'navigation-actions.ts'), 'utf8'), {
    fileName: 'navigation-actions.ts',
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const controlsSource = ts.transpileModule(readFileSync(path.join(root, 'settings-controls.tsx'), 'utf8'), {
    fileName: 'settings-controls.tsx',
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx', jsxFragmentFactory: 'Fragment' },
  }).outputText;

  const nshMock = {
    cleanup: () => {},
    colorScheme: () => (dark ? 'dark' : 'light'),
    computed: (fn: () => unknown) => fn,
    context: <T,>(initial: T) => {
      let current = initial;
      return Object.assign(() => current, {
        Provider(props: { value: T; children?: unknown }) {
          current = props.value;
          return { type: 'ContextProvider', props, children: props.children ? [props.children] : [] };
        },
      });
    },
    effect: () => {},
    Image: 'Image',
    lifecycle: () => 'active',
    platform: platformObj,
    reduceMotion: () => false,
    safeArea: () => ({ top: 0, right: 0, bottom: opts.safeBottom ?? 0, left: 0 }),
    Scroll: 'Scroll',
    setColorScheme: () => {},
    signal,
    Text: 'Text',
    token: (name: string) => (name === 'foreground' ? (dark ? '#f1ece8' : '#212121') : '#888888'),
    untracked: (fn: () => unknown) => fn(),
    View: 'View',
  };

  const baseModules: Record<string, unknown> = {
    nsh: nshMock,
    './glass-surface': { hasMacGlass: () => opts.os === 'macos' && Number.parseInt(platformObj.version, 10) >= 26 },
    'nsh/base': { AlertDialog: 'AlertDialog', Button: 'Button', Input: 'Input' },
    '../ui/src/lib/theme/baseTextColors': { withBaseTextFloor: (c: string) => c },
    './appearance': {
      nativeAppearance: { current: () => null },
      nativeAgentPaletteTokens: () => ({}),
      nativeChatTextStyle: () => ({ fontFamily: 'sans', fontSize: 13 }),
      nativeDensity: () => ({ settings: { groupMaterial: { borderRadius: 12, borderWidth: 0.5 }, page: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 24, gap: 16 } } }),
    },
    './kit': { createInterval: () => {}, createPullToRefresh: () => ({ onScrollDragEnd: () => {} }), createScopeLane: () => {}, createStore: () => [{}, () => {}], createTimeout: () => {}, createToastSignal: () => {}, queryClient: {} },
    './native-select': { NativeSelect: 'NativeSelect' },
    './i18n': { t: (key: string) => key },
    './state': { app: {}, captureHostOperation: () => null, captureHostRequest: () => null, epoch: () => 1 },
    './settings-protocol': { createSettingsTransaction: () => {} },
    './Icon': { Icon: 'Icon' },
    './chrome-decorations-catalog': { desktopChromeTokenColor: () => undefined },
    './error-notice': { NativeToast: 'NativeToast' },
    './navigation-inset': { androidNavigationHeaderTopInset: () => opts.androidHeaderInset ?? 0 },
  };

  const evalModule = (code: string, mods: Record<string, unknown>) => {
    const exports: Record<string, unknown> = {};
    vm.runInNewContext(code, {
      exports,
      jsx,
      If: 'If',
      Each: 'Each',
      Fragment: 'Fragment',
      require: (id: string) => {
        if (id === './appearance-colors') return mods.nsh;
        if (id in mods) return mods[id];
        throw new Error(`Unexpected module: ${id}`);
      },
    });
    return exports;
  };

  baseModules['./desktop-theme'] = evalModule(themeSource, baseModules);
  baseModules['./mobile-press-motion'] = evalModule(ts.transpileModule(readFileSync(path.join(root, 'mobile-press-motion.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText, baseModules);
  baseModules['./navigation-actions'] = evalModule(navSource, baseModules);
  return evalModule(controlsSource, baseModules) as typeof import('./settings-controls');
}

describe('SettingsPluginIcon and SettingsHeaderIconButton', () => {
  test('renders SVG plugin artwork on a transparent surface tinted to theme foreground', () => {
    const { SettingsPluginIcon } = loadSettingsControls({ os: 'macos', desktop: true, dark: true });
    const tree = SettingsPluginIcon({
      icon: 'plug',
      imageSource: 'data:image/svg+xml,%3Csvg/%3E',
      size: 20,
    }) as unknown as Node;

    const nodes = collectNodes(tree);
    const container = nodes[0]!;
    const containerStyle = container.props.style as Record<string, unknown>;
    expect(containerStyle.backgroundColor).toBeUndefined();
    expect(containerStyle.backgroundImage).toBeUndefined();

    const image = nodes.find(n => n.type === 'Image')!;
    expect(image).toBeDefined();
    expect((image.props.style as Record<string, unknown>).tintColor).toBe('#f1ece8ff');
    expect(nodes.find(n => n.type === 'Icon')).toBeUndefined();
  });

  test('keeps bitmap plugin artwork untinted on a transparent surface', () => {
    const { SettingsPluginIcon } = loadSettingsControls({ os: 'macos', desktop: true, dark: true });
    const tree = SettingsPluginIcon({
      icon: 'plug',
      imageSource: 'https://cdn.example/logo.png',
      size: 28,
    }) as unknown as Node;

    const nodes = collectNodes(tree);
    expect((nodes[0]!.props.style as Record<string, unknown>).backgroundColor).toBeUndefined();
    const image = nodes.find(n => n.type === 'Image')!;
    expect((image.props.style as Record<string, unknown>).tintColor).toBeUndefined();
  });

  test('falls back to a neutral subtle tile and muted icon without orange gradient when artwork is absent or fails', () => {
    const { SettingsPluginIcon } = loadSettingsControls({ os: 'macos', desktop: true, dark: true });
    const tree = SettingsPluginIcon({
      icon: 'plug',
      size: 20,
    }) as unknown as Node;

    const nodes = collectNodes(tree);
    const containerStyle = nodes[0]!.props.style as Record<string, unknown>;
    expect(containerStyle.backgroundImage).toBeUndefined();
    expect(containerStyle.backgroundColor).toBe('#f1ece814');
    const icon = nodes.find(n => n.type === 'Icon')!;
    expect(icon).toBeDefined();
    expect(icon.props.name).toBe('plug');
    expect(icon.props.color).not.toBe('#FFFFFF');
  });

  test('renders circular Liquid Glass header button on macOS desktop and preserves mobile navigation class on iOS', () => {
    const mac = loadSettingsControls({ os: 'macos', desktop: true, dark: true });
    const macBtn = mac.SettingsHeaderIconButton({
      testID: 'settings-collection-new',
      accessibilityLabel: 'Add',
      onPress: () => {},
      children: { type: 'Icon', props: { name: 'add', size: 15 }, children: [] } as never,
    }) as unknown as Node;

    expect(macBtn.type).toBe('Button');
    expect(macBtn.props.style).toMatchObject({
      width: 28,
      height: 28,
      borderRadius: 999,
      borderWidth: 0,
      backgroundColor: 'rgba(136, 136, 136, 0.8)',
      glassEffect: 'clear',
    });
    expect(macBtn.props.hoverStyle).toMatchObject({
      backgroundColor: 'rgba(143, 143, 143, 0.8)',
    });

    const ios = loadSettingsControls({ os: 'ios', desktop: false, version: '26' });
    const iosBtn = ios.SettingsHeaderIconButton({
      testID: 'settings-collection-new',
      accessibilityLabel: 'Add',
      placement: 'navigation',
      onPress: () => {},
      children: { type: 'Icon', props: { name: 'add', size: 20 }, children: [] } as never,
    }) as unknown as Node;

    expect(iosBtn.type).toBe('Button');
    expect(iosBtn.props.class).toContain('size-9');
    expect(iosBtn.props.class).toContain('rounded-full');
  });

  test('settingsPageContent tightens Android overlay header bottom gap and respects bottom safe area', () => {
    const android = loadSettingsControls({ os: 'android', desktop: false, androidHeaderInset: 92, safeBottom: 24 });
    expect(android.settingsPageContent()).toMatchObject({
      paddingTop: 96,
      paddingBottom: 48,
    });
    expect(android.settingsPageContent(60)).toMatchObject({
      paddingTop: 96,
      paddingBottom: 84,
    });

    const ios = loadSettingsControls({ os: 'ios', desktop: false, androidHeaderInset: 0, safeBottom: 34 });
    expect(ios.settingsPageContent()).toMatchObject({
      paddingTop: 12,
      paddingBottom: 58,
    });
  });

  test('SettingsWideSurfaceProvider enables compact PC-density geometry and centered padding on iPad', () => {
    const ios = loadSettingsControls({ os: 'ios', desktop: false, dark: true, safeBottom: 20 });
    expect(ios.settingsWideSurface()).toBe(false);
    expect(ios.settingsCardStyle().borderRadius).toBe(12);

    const wideNode = ios.SettingsWideSurfaceProvider({
      active: true,
      contentPaddingHorizontal: () => 96,
    }) as unknown as Node;
    (wideNode.type as (p: Record<string, unknown>) => unknown)(wideNode.props);
    expect(ios.settingsWideSurface()).toBe(true);
    expect(ios.settingsCardStyle().borderRadius).toBe(14);
    expect(ios.settingsPageContent()).toMatchObject({
      paddingHorizontal: 96,
      paddingTop: 14,
      paddingBottom: 48,
      gap: 13,
    });

    ios.SettingsCompactPaneProvider({ value: true });
    expect(ios.settingsPageContent()).toMatchObject({
      paddingHorizontal: 10,
      paddingTop: 10,
      gap: 8,
    });

    const headerBtn = ios.SettingsHeaderIconButton({
      testID: 'wide-add',
      accessibilityLabel: 'Add',
      onPress: () => {},
      children: { type: 'Icon', props: { name: 'add' }, children: [] } as never,
    }) as unknown as Node;
    expect(headerBtn.props.style).toMatchObject({ width: 30, height: 30, borderRadius: 8 });
  });
});
