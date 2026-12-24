import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { androidFloatingTabBar, nativeControlScale, nativeLayoutDensity } from './native-density';
import * as pressMotion from './mobile-press-motion';

const reduced = vi.hoisted(() => ({ value: false }));
vi.mock('nsh', () => ({ platform: { desktop: false }, reduceMotion: () => reduced.value }));

type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
const root = path.dirname(fileURLToPath(import.meta.url));
function load(file: string, padding: number, os?: 'ios' | 'android') {
  const platformOs = os ?? 'ios';
  const exports: Record<string, (...args: never[]) => Node> = {};
  const jsx = (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({ type, props: props ?? {}, children });
  vm.runInNewContext(ts.transpileModule(readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx' },
  }).outputText, { exports, jsx, performance, If: 'If', Each: 'Each', require(id: string) {
    if (id === 'nsh' || id === './appearance-colors') return { View: 'View', Text: 'Text', Image: 'Image', token: () => '#ffffffff', colorScheme: () => 'dark', platform: { os: platformOs, version: platformOs === 'ios' ? '26' : '15' }, safeArea: () => ({ top: 0, bottom: 16, left: 0, right: 0 }), lifecycle: () => 'active', nativeComponent: (name: string) => name, reduceMotion: () => true, computed: (read: () => unknown) => read, effect: () => {}, untracked: <T>(read: () => T) => read(), cleanup: () => {}, signal: <T>(value: T) => Object.assign(() => value, { set(next: T) { value = next; } }) };
    if (id === 'nsh/base') return { Button: 'Button', Input: 'Input', Switch: 'Switch' };
    if (id === 'nsh/mobile') return { TabBar: 'TabBar', Icon: 'TabBarIcon' };
    if (id === '../ui/src/components/icon/sprite') return {
      iconSpriteData: {
        folder: '<path d="folder"/>',
        'folder-fill': '<path fill="currentColor" d="folder-fill"/>',
        sparkling: '<path d="sparkling"/>',
        'sparkling-fill': '<path fill="currentColor" d="sparkling-fill"/>',
        calendar: '<path d="calendar"/>',
        'calendar-fill': '<path fill="currentColor" d="calendar-fill"/>',
        'settings-3': '<path d="settings-3"/>',
        'settings-3-fill': '<path fill="currentColor" d="settings-3-fill"/>',
      },
    };
    if (id === './native-select') return { NativeSelect: 'NativeSelect' };
    if (id === './native-switch') return { NativeSwitch: 'Switch' };
    if (id === './appearance') return { nativeDensity: () => nativeLayoutDensity(padding, os), nativeChatTextStyle: () => ({ fontSize: 13 }), nativeAppearance: { current: () => null } };
    if (id === './appearance-core') return { nativeWebThemeForVariant: () => ({ colors: { primary: { base: 'theme-primary' } } }) };
    if (id === './native-density') return { androidFloatingTabBar, nativeControlScale };
    if (id === './mobile-press-motion') return pressMotion;
    if (id === './wide-shell') return {
      tabBarFrame: (width?: number) => width === undefined ? { position: 'absolute', left: 0, right: 0, bottom: 0 } : { position: 'absolute', left: 0, bottom: 0, width },
      usesSystemTabBar: (targetOs: string, width?: number) => targetOs === 'ios' && width === undefined,
    };
    if (id === './desktop-theme') return { mobileComposerFrostBorderStyle: () => ({}) };
    if (id === './desktop-chrome-slot') return { DesktopChromeSlot: 'DesktopChromeSlot', hasActiveChromeSlot: () => false };
    if (id === './glass-surface') return { androidGlass: () => false, androidGlassMotion: () => false, androidFloatingSurface: () => ({ backgroundColor: '#1a1a1a', borderWidth: 0.5 }) };
    if (id === './i18n') return { t: (key: string) => key };
    if (id === './Icon') return { Icon: 'Icon' };
    if (id === './navigation-actions') return { navigationIconActionClass: () => '' };
    if (id === './navigation-inset') return { androidNavigationHeaderTopInset: () => 0 };
    if (id === './error-notice') return { NativeToast: 'NativeToast' };
    if (id === './state') return { app: { connection: () => null, online: () => true, runtimeScope: () => 1 }, captureHostOperation: () => ({ current: () => false }), epoch: () => 1 };
    if (id === './usage-currency') return { loadUsageCurrencyPreference: () => Promise.resolve(), usageDisplayCurrency: () => 'CNY' };
    if (id === './usage-insights-cache') return { loadUsageInsightsCache: () => Promise.resolve(), readCachedUsageAnalytics: () => null, writeCachedUsageAnalytics: () => {}, usageHostCacheKey: () => null };
    if (id === './usage-insights-core') return {
      buildUsageAnalyticsRequestPath: () => '/usage',
      formatInsightsCompactOrbCurrency: () => '¥2.1K',
      isUsageAnalyticsResponse: () => false,
      isUsageHeroSummaryFresh: () => true,
      publishUsageHeroSummary: () => {},
      readCachedUsageHeroSummary: () => ({ identityKey: null, fetchedAt: 1, hasAnalytics: true, costUsd: 300, totalTokens: 1000 }),
      resolveUsageOrbTone: () => 'warm',
      subscribeUsageHeroSummary: () => () => {},
      summarizeUsageHero: () => null,
    };
    if (id === '../ui/src/lib/assistant-avatar/engine') return { assistantAvatarArtboard: () => ({ size: 24, cx: 12, cy: 12 }), assistantAvatarStillModel: () => ({ mode: 'sphere', bodyD: '', inkPaint: '#000', spotPaint: '#fff' }), assistantAvatarSvg: () => '<svg/>' };
    if (id === '../ui/src/lib/assistant-avatar/recipe') return { resolveAssistantAvatar: () => ({}) };
    if (id === './settings-protocol' || id === './chat-identity' || id === '../ui/src/components/layout/contextPanelSessionExecution' || id === '../ui/src/components/ui/heightSnapPhysics') return {};
    if (id === './chat-haptics') return { chatPressFeedback: () => {} };
    if (id === './voice-activity-icon') return { NativeVoiceActivityIcon: 'NativeVoiceActivityIcon' };
    if (id === './android-composer-glass') return { AndroidComposerGlass: 'AndroidComposerGlass' };
    if (id === './composer-surface') return { nativeComposerSurface: { glassEffect: 'regular' } };
    if (id === './kit' || id === './kit/store' || id === './kit/primitives' || id === './kit/scope') {
      const sig = <T>(v: T) => Object.assign(() => v, { set(n: T) { v = n; } });
      const createStore = <T extends Record<string, unknown>>(init: T) => {
        const st: Record<string, ReturnType<typeof sig>> = {};
        for (const k of Object.keys(init)) st[k] = sig(init[k]);
        const set = (k: string | Partial<T>, v?: unknown) => {
          if (typeof k === 'string') st[k]?.set(typeof v === 'function' ? (v as (p: unknown) => unknown)(st[k]()) : v);
          else if (k && typeof k === 'object') for (const [p, val] of Object.entries(k)) st[p]?.set(val);
        };
        return [st, Object.assign(set, { reset: () => {}, peek: () => init })] as const;
      };
      return {
        createStore,
        createActive: (fn: () => boolean = () => true) => fn,
        createTimeout: () => ({ schedule: () => {}, clear: () => {}, active: () => false }),
        createInterval: () => {},
        createPullToRefresh: () => ({ refreshing: () => false, trigger: async () => {}, onScrollDragEnd: () => {} }),
        createToastSignal: (fn: () => unknown) => fn,
        createScopeLane: () => ({ lane: () => null, current: () => false, displayCurrent: () => true, active: () => false, identityKey: '', capture: () => { throw new Error('stale'); }, onRetire: () => () => {}, onLane: () => () => {} }),
        queryClient: { invalidateQueries: () => {}, subscribe: () => () => {} },
      };
    }
    throw new Error('Unexpected density render dependency: ' + id);
  } });
  return exports;
}
function find(node: Node, type: string): Node {
  if (node.type === type) return node;
  for (const child of node.children) if (child && typeof child === 'object' && 'props' in child) {
    try { return find(child as Node, type); } catch { /* Try the next child. */ }
  }
  throw new Error('Missing render node: ' + type);
}

it.each([50, 100, 105, 200])('SettingsTextInput %s%% keeps the real input, font seam and exact edit callback', padding => {
  const controls = load('settings-controls.tsx', padding) as unknown as typeof import('./settings-controls');
  const change = vi.fn(), field = controls.SettingsTextInput({ accessibilityLabel: 'title', value: 'draft', onChange: change, inputStyle: { fontFamily: 'monospace', fontSize: 18 }, testID: 'editor' }) as Node;
  const input = find(field, 'Input'), style = input.props.style as Record<string, number | string>;
  expect(style.paddingHorizontal).toBe(8);
  expect(style.minHeight).toBe(36);
  expect(style.fontFamily).toBe('monospace'); expect(style.fontSize).toBe(18);
  expect(input.props.value).toBe('draft'); expect(input.props.testID).toBe('editor');
  (input.props.onChange as (event: { value: string }) => void)({ value: '编辑中' });
  expect(change.mock.calls).toEqual([['编辑中']]);
});

it.each([50, 100, 105, 200])('composer chrome %s%% retains its sole measured-height broadcast and fixed compact geometry', padding => {
  const controls = load('chat-chrome-surfaces.tsx', padding) as unknown as typeof import('./chat-chrome-surfaces');
  const onHeight = vi.fn();
  const tree = controls.NativeComposerChrome({ state: { dock: 0 }, expanded: false, bottomPadding: 29, children: 'same-editor', compact: 'compact-controls', onHeight }) as Node;
  const [scrim, shell] = tree.children as [Node, Node];
  const [, slot] = shell.children as [Node, Node];
  const [, editor, compact] = slot.children as [Node, Node, Node];
  expect(editor.children).toEqual(['same-editor']);
  expect(scrim.props.style).toMatchObject({ top: 0, bottom: 0, pointerEvents: 'none', backgroundImage: 'linear-gradient(to bottom, #ffffff00 0%, #ffffff52 65%, #ffffffe6 100%)' });
  const style = compact.props.style as Record<string, unknown>;
  expect(shell.props.style).toMatchObject({ paddingTop: 6, paddingBottom: 29 });
  expect(style.height).toBe(44); expect(style.width).toBeUndefined();
  expect(style.paddingHorizontal).toBeCloseTo(10 * Math.sqrt(padding / 100));
  expect(style.gap).toBeCloseTo(12 * Math.sqrt(padding / 100));
  (tree.props.onLayout as (event: unknown) => void)({ bounds: { size: { height: 212.25 } } });
  expect(onHeight.mock.calls).toEqual([[212.25]]);
});

it.each([50, 100, 105, 200])('send/stop %s%% share spacing geometry and retain delivery callbacks with a 44pt effective target', padding => {
  const controls = load('composer-send.tsx', padding) as unknown as typeof import('./composer-send');
  const send = vi.fn(), stop = vi.fn();
  const tree = controls.NativeComposerSend({ disabled: false, inFlight: false, onPress: send, canAbort: true, hasContent: false, onStop: stop }) as Node;
  const state = tree.children[0] as Node;
  const sendButton = state.props.else as Node, stopButton = state.children[0] as Node;
  expect(state.props.when).toBe(true);
  expect(sendButton.props.style).toEqual(stopButton.props.style);
  const size = sendButton.props.style as { width: number; height: number };
  expect(size.width).toBeCloseTo(32 * Math.sqrt(padding / 100));
  expect(size.height + 2 * Number(sendButton.props.hitSlop)).toBeGreaterThanOrEqual(44);
  (stopButton.props.onPress as () => void)(); expect(stop).toHaveBeenCalledOnce();
  const pending = controls.NativeComposerSend({ disabled: false, inFlight: true, onPress: send, canAbort: true, hasContent: true, onStop: stop }) as Node;
  const pendingState = pending.children[0] as Node;
  expect(pendingState.props.when).toBe(false);
  expect((pendingState.props.else as Node).props.disabled).toBe(true);
  expect(send).not.toHaveBeenCalled();
  (sendButton.props.onPress as () => void)(); expect(send).toHaveBeenCalledOnce();
});

it('iOS keeps the localized tab name bound to the native owner without a bot avatar and aligns outline/filled SVGs with Android', () => {
  const { NativeTabBar } = load('native-tab-bar.tsx', 100, 'ios') as unknown as typeof import('./native-tab-bar');
  const render = (title: string, avatar?: { index: number; seed: string }) => {
    const tree = NativeTabBar({ selectedIndex: 0, onChange: vi.fn(), onHeight: vi.fn(), avatar, items: [
      { title: 'Projects', icon: 'folder', glyph: 'folder' },
      { title, icon: 'sparkles', glyph: 'sparkling' },
      { title: 'Scheduled', icon: 'calendar', glyph: 'calendar' },
      { title: 'Settings', icon: 'gearshape', glyph: 'settings-3' },
    ] }) as Node;
    const container = tree.children[0] as Node;
    const tabBar = container.children[0] as Node;
    const owner = container.children[1] as Node;
    const renderOwner = owner.type as (props: Node['props']) => Node;
    return { tabBar, owner: renderOwner(owner.props).props };
  };
  const zh = render('助理');
  expect(zh.owner).toMatchObject({ index: 1, title: '助理', png: '' });
  expect(render('Assistant').owner).toMatchObject({ index: 1, title: 'Assistant', png: '' });
  expect(zh.tabBar.props.labelVisibility).toBe('hidden');
  const tabItems = zh.tabBar.props.items as Array<{ title: string; icon?: Node; selectedIcon?: Node }>;
  expect(tabItems).toHaveLength(4);
  for (const [idx, [outline, filled]] of [
    ['folder', 'folder-fill'],
    ['sparkling', 'sparkling-fill'],
    ['calendar', 'calendar-fill'],
    ['settings-3', 'settings-3-fill'],
  ].entries()) {
    expect(tabItems[idx]!.icon?.type).toBe('TabBarIcon');
    expect(String(tabItems[idx]!.icon?.props.svg)).toContain(`viewBox="-2 -2 28 28"`);
    expect(String(tabItems[idx]!.icon?.props.svg)).toContain(`d="${outline}"`);
    expect(tabItems[idx]!.selectedIcon?.type).toBe('TabBarIcon');
    expect(String(tabItems[idx]!.selectedIcon?.props.svg)).toContain(`viewBox="-2 -2 28 28"`);
    expect(String(tabItems[idx]!.selectedIcon?.props.svg)).toContain(`d="${filled}"`);
  }
  const withAvatar = render('助理', { index: 1, seed: 'bot-a' });
  const avatarItems = withAvatar.tabBar.props.items as Array<{ title: string; icon?: Node; selectedIcon?: Node }>;
  expect(avatarItems[0]!.icon?.type).toBe('TabBarIcon');
  expect(avatarItems[1]).toEqual({ title: '助理' });
  expect(avatarItems[2]!.selectedIcon?.type).toBe('TabBarIcon');
});

it('Android glass tabs track a horizontal drag without navigating until release and cancel cleanly', () => {
  const { NativeTabBar } = load('native-tab-bar.tsx', 100, 'android') as unknown as typeof import('./native-tab-bar');
  const onChange = vi.fn();
  const render = (nativeGlass: boolean) => (NativeTabBar({ nativeGlass, selectedIndex: 0, onChange, onHeight: vi.fn(),
    items: Array.from({ length: 4 }, () => ({ title: 'Tab', icon: 'folder', glyph: 'folder' as const })),
  }) as Node).children[0] as Node;
  const track = render(true).props as Record<string, (...args: unknown[]) => unknown>;
  expect(track.onMoveShouldSetResponderCapture).toBeTypeOf('function');
  track.onLayout({ bounds: { size: { width: 288 } } });
  const finger = (x: number) => ({ pageX: x + 20, pageY: 100, touches: [{}] });
  track.onTouchStartCapture(finger(35));
  expect(track.onMoveShouldSetResponderCapture(finger(40), { dx: 5, dy: 14, numberActiveTouches: 1 })).toBe(false);
  track.onTouchStartCapture(finger(35));
  expect(track.onMoveShouldSetResponderCapture(finger(48), { dx: 13, dy: 0, numberActiveTouches: 1 })).toBe(true);
  track.onResponderGrant(finger(48));
  expect(track.onResponderMove).toBeUndefined();
  expect(onChange).not.toHaveBeenCalled();
  track.onResponderRelease(finger(185));
  expect(onChange.mock.calls).toEqual([[2]]);
  track.onTouchStartCapture(finger(35));
  track.onResponderGrant(finger(100));
  track.onResponderTerminate();
  track.onResponderRelease(finger(240));
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(render(false).props.panActivation).toBeUndefined();
});

it('renders idle dictation inside NativeComposerSend as a solid foreground disc matching send-disc', () => {
  const controls = load('composer-send.tsx', 100, 'ios') as unknown as typeof import('./composer-send');
  const onDictate = vi.fn();
  const tree = controls.NativeComposerSend({
    testIDPrefix: 'compact-', compact: true, filledWhenDisabled: true, disabled: true, inFlight: false, hasContent: false, onPress: () => {},
    dictation: { enabled: () => true, recording: () => false, onPress: onDictate },
  }) as Node;
  expect(tree.props.when).toBe(true);
  const button = tree.children[0] as Node;
  expect(button.props.testID).toBe('compact-dictation');
  const iconBranch = button.children[0] as Node;
  expect(iconBranch.props.when).toBe(false);
  const disc = iconBranch.props.else as Node;
  expect(disc.props.testID).toBe('compact-dictation-disc');
  expect(String(disc.props.class)).toContain('bg-foreground');
  expect(disc.props.style).toEqual({ width: 26, height: 26 });
  const icon = disc.children[0] as Node;
  expect(icon.props.name).toBe('mic');
  expect(icon.props.tone).toBe('background');
  (button.props.onPress as () => void)();
  expect(onDictate).toHaveBeenCalledOnce();
});

it('mounts the hold-to-talk touch layer over the compact microphone button as a sibling overlay', () => {
  const controls = load('composer-send.tsx', 100, 'ios') as unknown as typeof import('./composer-send');
  const touch = { type: 'NativeHoldToTalkTouch' };
  const tree = controls.NativeComposerSend({
    testIDPrefix: 'compact-', compact: true, filledWhenDisabled: true, disabled: true, inFlight: false, hasContent: false, onPress: () => {},
    dictation: { enabled: () => true, recording: () => false, onPress: () => {} }, dictationTouch: touch as never,
  }) as Node;
  const wrapper = tree.children[0] as Node;
  expect(wrapper.type).toBe('View');
  expect((wrapper.children[0] as Node).props.testID).toBe('compact-dictation');
  expect(wrapper.children[1]).toBe(touch);
});

it.each([false, true])('Android tabs respect reduced motion (%s) and share compact 54dp geometry with the usage dock while iOS orb stays 62pt', (reduceMotion) => {
  reduced.value = reduceMotion;
  const tabBar = load('native-tab-bar.tsx', 100, 'android') as unknown as typeof import('./native-tab-bar');
  const androidOrb = load('usage-dock-bar.tsx', 100, 'android') as unknown as typeof import('./usage-dock-bar');
  const iosOrb = load('usage-dock-bar.tsx', 100, 'ios') as unknown as typeof import('./usage-dock-bar');
  const onHeight = vi.fn();
  const barTree = tabBar.NativeTabBar({
    testID: 'main-tabs',
    selectedIndex: 0,
    onChange: () => {},
    onHeight,
    avatar: { index: 1, seed: 'bot-a' },
    items: [
      { title: '项目', icon: 'folder', glyph: 'folder' },
      { title: '助理', icon: 'sparkles', glyph: 'sparkling' },
      { title: '自动化', icon: 'calendar', glyph: 'calendar' },
      { title: '设置', icon: 'gearshape', glyph: 'settings-3' },
    ],
  }) as Node;
  expect(barTree.props.style).toMatchObject({
    paddingLeft: androidFloatingTabBar.horizontalInset,
    paddingRight: androidFloatingTabBar.horizontalInset,
    paddingTop: androidFloatingTabBar.topPadding,
    paddingBottom: 20,
    gap: androidFloatingTabBar.trailingGap,
  });
  const capsule = barTree.children[0] as Node;
  expect(capsule.props.style).toMatchObject({
    height: androidFloatingTabBar.height,
    borderRadius: androidFloatingTabBar.height / 2,
    padding: androidFloatingTabBar.padding,
  });
  const tabs = capsule.children.find(Array.isArray) as Node[];
  for (const tab of tabs) {
    expect(tab.props.style).toMatchObject(pressMotion.mobilePressTransition('control'));
    expect(tab.props.activeStyle).toEqual(pressMotion.mobilePressActiveStyle('control'));
    expect(() => find(tab, 'Text')).toThrow('Missing render node: Text');
  }
  const firstTab = tabs[0]!;
  expect(firstTab.props.accessibilityLabel).toBe('项目');
  expect((find(firstTab, 'If').props.else as Node).props).toMatchObject({ name: 'folder-fill', size: androidFloatingTabBar.iconSize, color: 'theme-primary', opacity: undefined });
  expect(find(tabs[1]!, 'Image').props.style).toEqual({ width: androidFloatingTabBar.avatarSize, height: androidFloatingTabBar.avatarSize });
  expect((find(tabs[2]!, 'If').props.else as Node).props).toMatchObject({ name: 'calendar', size: androidFloatingTabBar.iconSize, opacity: 0.55 });
  expect(firstTab.props.style).toMatchObject({
    height: androidFloatingTabBar.tabHeight,
    borderRadius: androidFloatingTabBar.tabHeight / 2,
  });

  const androidOrbTree = androidOrb.UsageDockBar({ active: true, selected: false, onSelect: () => {} }) as Node;
  const androidOrbButton = find(androidOrbTree, 'Button');
  expect(androidOrbButton.props.style).toMatchObject({
    width: androidFloatingTabBar.height,
    height: androidFloatingTabBar.height,
    borderRadius: androidFloatingTabBar.height / 2,
  });
  const androidSpend = find(androidOrbButton, 'Text');
  expect(androidSpend.props.style).toMatchObject({
    fontSize: androidFloatingTabBar.orbLabelSize,
    lineHeight: androidFloatingTabBar.orbLabelLineHeight,
  });

  const iosOrbTree = iosOrb.UsageDockBar({ active: true, selected: false, onSelect: () => {} }) as Node;
  const iosOrbButton = find(iosOrbTree, 'Button');
  expect(iosOrbButton.props.style).toMatchObject({ width: 62, height: 62, borderRadius: 31 });
});

it('renders only send/stop without a second dictation button when dictation is omitted in wide iPad mode', () => {
  const controls = load('composer-send.tsx', 100, 'ios') as unknown as typeof import('./composer-send');
  const onSend = vi.fn(), onStop = vi.fn();

  // Empty & idle: disabled filled send button (no duplicate mic).
  const emptyTree = controls.NativeComposerSend({
    filledWhenDisabled: true, disabled: true, inFlight: false, hasContent: false, onPress: onSend,
    dictation: undefined, dictationID: 'send-dictation',
  }) as Node;
  const emptyState = emptyTree.children[0] as Node;
  expect(Boolean(emptyState.props.when)).toBe(false);
  const disabledSend = emptyState.props.else as Node;
  expect(disabledSend.props.testID).toBe('send');
  expect(disabledSend.props.disabled).toBe(true);

  // With content: enabled send button.
  const contentTree = controls.NativeComposerSend({
    filledWhenDisabled: true, disabled: false, inFlight: false, hasContent: true, onPress: onSend,
    dictation: undefined, dictationID: 'send-dictation',
  }) as Node;
  const sendButton = (contentTree.children[0] as Node).props.else as Node;
  expect(sendButton.props.testID).toBe('send');
  expect(sendButton.props.disabled).toBe(false);
  (sendButton.props.onPress as () => void)();
  expect(onSend).toHaveBeenCalledTimes(1);

  // Busy without content: stop button.
  const busyTree = controls.NativeComposerSend({
    filledWhenDisabled: true, disabled: true, inFlight: false, canAbort: true, hasContent: false, onPress: onSend, onStop,
    dictation: undefined, dictationID: 'send-dictation',
  }) as Node;
  const stopBranch = busyTree.children[0] as Node;
  expect(stopBranch.props.when).toBe(true);
  const stopButton = stopBranch.children[0] as Node;
  expect(stopButton.props.testID).toBe('stop');
  (stopButton.props.onPress as () => void)();
  expect(onStop).toHaveBeenCalledTimes(1);
});
