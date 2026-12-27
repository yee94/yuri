import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, test, vi } from 'vitest';
import { androidChatHeaderLayout } from './chat-header-layout';
import { HEADER_FADE_LENGTH } from './outer-header-core';

type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
type PageProps = Parameters<typeof import('./navigation-page').NavPage>[0];
const source = ts.transpileModule(readFileSync(new URL('./navigation-page.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx' },
}).outputText;

function load(os = 'ios', installed = true, options?: { safeTop?: number; inSheet?: boolean; hostCall?: ReturnType<typeof vi.fn>; desktop?: boolean; reservesLeading?: boolean; windowWidth?: number }) {
  const hostCall = options?.hostCall ?? vi.fn(async () => true);
  const haptic = vi.fn();
  const safeTop = options?.safeTop ?? 24;
  const inSheet = options?.inSheet ?? false;
  const isDesktop = options?.desktop ?? false;
  const reservesLeading = options?.reservesLeading ?? installed;
  const windowWidth = options?.windowWidth ?? 402;
  function createContext<T>(initial: T) {
    let current = initial;
    const read = Object.assign(() => current, {
      Provider(props: { value: T; children?: unknown }) {
        current = props.value;
        return { type: 'ContextProvider', props, children: props.children ? [props.children] : [] };
      },
    });
    return read;
  }
  const dependencies: Record<string, unknown> = {
    nsh: {
      context: createContext,
      split: (props: Record<string, unknown>, keys: string[]) => [
        Object.fromEntries(Object.entries(props).filter(([key]) => keys.includes(key))),
        Object.fromEntries(Object.entries(props).filter(([key]) => !keys.includes(key))),
      ],
      platform: { os, desktop: isDesktop, version: os === 'ios' ? '26.5' : '35' },
      host: { params: { fixedNavigationBack: installed, fixedNavigationBackReservesLeading: reservesLeading, desktop: isDesktop }, call: hostCall },
      safeArea: () => ({ top: safeTop, bottom: 0, left: 0, right: 0 }),
      windowSize: () => ({ width: windowWidth, height: 874 }),
      token: (name: string) => `token(${name})`,
      Text: 'Text',
      View: 'View',
    },
    'nsh/base': { Button: 'Button', NavPage: 'BaseNavPage' },
    './chat-header-layout': { androidChatHeaderLayout },
    './chat-chrome-native': { NativeChatBackButton: 'FixedBack' },
    './chat-haptics': { chatPressFeedback: haptic },
    './glass-surface': { androidFloatingSurface: () => ({ backgroundColor: '#111111', borderWidth: 0.5 }), androidFlatSurface: () => ({ backgroundColor: '#111111', borderWidth: 0.5 }) },
    './desktop-theme': {
      DESKTOP_BUTTON_ACTIVE_STYLE: { transform: [{ scale: 0.98 }] },
      desktopGlassDividerColor: () => 'rgba(255, 255, 255, 0.06)',
      desktopGlassHoverFill: () => 'rgba(255, 255, 255, 0.07)',
      desktopPalette: () => ({ foreground: '#DEDEDE', mutedForeground: '#848484' }),
    },
    './Icon': { Icon: 'Icon' },
    './i18n': { t: (key: string) => key },
    './navigation-inset': {
      AndroidNavigationHeaderInsetProvider: (props: { value: () => number; children?: unknown }) => ({ type: 'ContextProvider', props, children: props.children ? [props.children] : [] }),
      androidNavigationInSheet: () => inSheet,
    },
    './outer-header': { headerFadeStyle: (total: number, top = 0) => ({ backgroundImage: `fade(${total},${top})` }) },
    './outer-header-core': { HEADER_FADE_LENGTH },
    './mobile-press-motion': { mobilePressClass: () => '' },
  };
  const exports = {} as typeof import('./navigation-page');
  vm.runInNewContext(source, { exports, If: 'If', require: (id: string) => dependencies[id],
    jsx: (type: unknown, props: Record<string, unknown>, ...children: unknown[]): Node => ({ type, props: props ?? {}, children }) });
  return { exports, hostCall, haptic };
}

function page(props: PageProps, os = 'ios', installed = true) {
  return load(os, installed).exports.NavPage(props) as unknown as Node;
}

function button(page: Node) {
  const conditional = page.children[0] as Node;
  expect(conditional.props.when).toBe(true);
  const props = (conditional.children[0] as Node).props;
  const command = vi.fn();
  (props.ref as (ref: { command: typeof command }) => void)({ command });
  return { props, command, press: props.onPress as () => void };
}

test('iOS fixed back replaces the system button and preserves the swipe and dismiss contracts', () => {
  const onDismiss = vi.fn(), onBackPress = vi.fn();
  const view = page({ onDismiss, onBackPress, popOnSwipe: false });
  expect(view.props).toMatchObject({ headerBackVisible: false, onDismiss, onBackPress, popOnSwipe: false });
  const fixed = button(view);
  fixed.press();
  expect(onBackPress).toHaveBeenCalledOnce();
  expect(fixed.command).toHaveBeenCalledExactlyOnceWith('pop');
  expect(onDismiss).not.toHaveBeenCalled();
});

test('blocked pages delegate Back to the existing handler without popping', () => {
  const onBackPress = vi.fn();
  const fixed = button(page({ popOnBack: false, onBackPress }));
  fixed.press();
  expect(onBackPress).toHaveBeenCalledOnce();
  expect(fixed.command).not.toHaveBeenCalled();
});

test('custom Back keeps its identity and guard, including on a hidden-header page', () => {
  const onPress = vi.fn();
  let disabled = true;
  const fixedBack = { id: 'preview-back', label: 'Exit preview', onPress, standalone: true, get disabled() { return disabled; } };
  const fixed = button(page({ headerVisible: false, fixedBack }));
  expect(fixed.props).toMatchObject({ identifier: 'preview-back', label: 'Exit preview', standalone: true, disabled: true });
  fixed.press();
  expect(onPress).not.toHaveBeenCalled();
  disabled = false;
  fixed.press();
  expect(onPress).toHaveBeenCalledOnce();
  expect(fixed.command).not.toHaveBeenCalled();
});

test('pages with their own back chrome and older hosts retain their configured page', () => {
  expect((page({ headerBackVisible: false }).children[0] as Node).props.when).toBe(false);
  expect((page({ headerVisible: false }).children[0] as Node).props.when).toBe(false);
  const view = page({ headerBackVisible: true }, 'ios', false);
  expect(view.props.headerBackVisible).toBe(true);
  expect(view.children).toEqual([]);
});

test('Android hides system Toolbar and renders the unified translucent fade header over content', () => {
  const hostCall = vi.fn(async () => true);
  const { exports, haptic } = load('android', false, { safeTop: 24, hostCall });
  const onBackPress = vi.fn();
  const right = { type: 'SaveAction' } as never;
  const view = exports.NavPage({ title: 'Appearance', overlayContent: true, headerRight: right, onBackPress }) as unknown as Node;
  expect(view.props).toMatchObject({ headerVisible: false, headerTransparent: true, headerLeft: undefined, headerRight: undefined, headerTitle: undefined });

  const provider = view.children[0] as Node;
  expect((provider.props.value as () => number)()).toBe(24 + androidChatHeaderLayout.contentHeight);
  const contentWrapper = provider.children[0] as Node;
  expect(contentWrapper.props.style).toBeUndefined();

  const headerCond = view.children[1] as Node;
  expect(headerCond.props.when).toBe(true);
  const headerCall = headerCond.children[0] as Node;
  const headerTree = (headerCall.type as (props: Record<string, unknown>) => Node)(headerCall.props);
  expect(headerTree.props.testID).toBe('nav-header-root');
  expect(headerTree.props.style).toMatchObject({ position: 'absolute', top: 0, left: 0, right: 0, paddingTop: 24, pointerEvents: 'box-none' });

  const fade = headerTree.children[0] as Node;
  expect(fade.props.testID).toBe('nav-header-fade');
  expect(fade.props.style).toMatchObject({
    height: 24 + androidChatHeaderLayout.contentHeight + HEADER_FADE_LENGTH,
    backgroundImage: `fade(${24 + androidChatHeaderLayout.contentHeight + HEADER_FADE_LENGTH},24)`,
    pointerEvents: 'none',
  });

  const row = headerTree.children[1] as Node;
  const leading = row.children[0] as Node;
  const backButton = leading.children[0] as Node;
  expect(backButton.props.testID).toBe('navigation-back');
  expect(backButton.props.style).toMatchObject({ width: androidChatHeaderLayout.button, height: androidChatHeaderLayout.button, borderRadius: 999, backgroundColor: '#111111' });
  (backButton.props.onPress as () => void)();
  expect(haptic).toHaveBeenCalledOnce();
  expect(hostCall).toHaveBeenCalledExactlyOnceWith('navigation.back');
  expect(onBackPress).not.toHaveBeenCalled();
});

test('Android respects popOnBack=false, hidden headers, non-overlay padding, and inset reset inside sheets', () => {
  const hostCall = vi.fn(async () => true);
  const { exports } = load('android', false, { safeTop: 30, hostCall });
  const onBackPress = vi.fn();
  const blocked = exports.NavPage({ title: 'Edit', popOnBack: false, onBackPress }) as unknown as Node;
  const provider = blocked.children[0] as Node;
  expect((provider.props.value as () => number)()).toBe(0);
  expect((provider.children[0] as Node).props.style).toEqual({ paddingTop: 30 + androidChatHeaderLayout.contentHeight });

  const headerCall = (blocked.children[1] as Node).children[0] as Node;
  const headerTree = (headerCall.type as (props: Record<string, unknown>) => Node)(headerCall.props);
  const backButton = ((headerTree.children[1] as Node).children[0] as Node).children[0] as Node;
  (backButton.props.onPress as () => void)();
  expect(onBackPress).toHaveBeenCalledOnce();
  expect(hostCall).not.toHaveBeenCalled();

  const hidden = exports.NavPage({ title: 'Home', headerVisible: false }) as unknown as Node;
  expect((hidden.children[1] as Node).props.when).toBe(false);
  expect(((hidden.children[0] as Node).children[0] as Node).props.style).toBeUndefined();

  const sheetNav = load('android', false, { safeTop: 30, inSheet: true }).exports.NavPage({ title: 'Voice test' }) as unknown as Node;
  expect(((sheetNav.children[0] as Node).children[0] as Node).props.style).toEqual({ paddingTop: androidChatHeaderLayout.contentHeight });
  const sheetHeaderCall = (sheetNav.children[1] as Node).children[0] as Node;
  const sheetHeaderTree = (sheetHeaderCall.type as (props: Record<string, unknown>) => Node)(sheetHeaderCall.props);
  expect(sheetHeaderTree.props.style).toMatchObject({ paddingTop: 0 });
  expect((sheetHeaderTree.children[0] as Node).props.style).toMatchObject({
    height: androidChatHeaderLayout.contentHeight + HEADER_FADE_LENGTH,
    backgroundImage: `fade(${androidChatHeaderLayout.contentHeight + HEADER_FADE_LENGTH},0)`,
  });
});

test('Desktop NavPage renders symmetric 44px header with titleOverride, trailingAction flex slot, and honors suppressHeader', () => {
  const { exports } = load('macos', false, { desktop: true });
  const applyCtx = (value: Parameters<typeof exports.DesktopNavPageProvider>[0]) => {
    const providerNode = exports.DesktopNavPageProvider(value) as unknown as Node;
    (providerNode.type as (p: Record<string, unknown>) => unknown)(providerNode.props);
  };
  const closeAction = { type: 'CloseAction' } as never;
  applyCtx({
    suppressBack: true,
    showTitle: true,
    headerHeight: 44,
    titleOverride: () => 'Idea',
    trailingAction: () => closeAction,
  });
  const saveAction = { type: 'SaveAction' } as never;
  const view = exports.NavPage({ title: 'Assistants', headerRight: saveAction }) as unknown as Node;
  const headerCond = view.children[1] as Node;
  expect(headerCond.props.when).toBe(true);
  const headerBar = headerCond.children[0] as Node;
  expect(headerBar.props.testID).toBe('desktop-nav-page-header');
  expect(headerBar.props.style).toMatchObject({
    height: 44,
    paddingLeft: 18,
    paddingRight: 10,
    borderBottomWidth: 0.5,
  });
  const leftSlot = headerBar.children[0] as Node;
  const titleCond = leftSlot.children[2] as Node;
  expect(titleCond.props.when).toBe(true);
  const titleNode = titleCond.children[0] as Node;
  expect(titleNode.props.testID).toBe('desktop-nav-page-title');
  expect(titleNode.children).toEqual(['Idea']);

  const rightCond = headerBar.children[1] as Node;
  expect(rightCond.props.when).toBe(true);
  const rightGroup = rightCond.children[0] as Node;
  expect((rightGroup.children[0] as Node).props.when).toBe(true);
  expect((rightGroup.children[1] as Node).props.when).toBe(true); // hairline divider between headerRight and trailingAction
  expect((rightGroup.children[2] as Node).children[0]).toBe(closeAction);

  applyCtx({ suppressHeader: true });
  const suppressed = exports.NavPage({ title: 'Hidden', headerRight: saveAction }) as unknown as Node;
  expect((suppressed.children[1] as Node).props.when).toBe(false);
});

test('Embedded NavPage renders an inline header with topInset on iOS and resets Android overlay inset', () => {
  for (const os of ['ios', 'android'] as const) {
    const { exports } = load(os, true, { safeTop: 24, desktop: false });
    const providerNode = exports.DesktopNavPageProvider({
      embedded: true,
      topInset: 24,
      dividerColor: 'rgba(0,0,0,0.08)',
      showTitle: true,
      headerHeight: 44,
      onPop: vi.fn(),
    }) as unknown as Node;
    (providerNode.type as (p: Record<string, unknown>) => unknown)(providerNode.props);
    const view = exports.NavPage({ title: 'General' }) as unknown as Node;
    expect(view.type).toBe('View');
    const headerCond = view.children[1] as Node;
    expect(headerCond.props.when).toBe(true);
    const headerBar = headerCond.children[0] as Node;
    expect(headerBar.props.testID).toBe('desktop-nav-page-header');
    expect(headerBar.props.style).toMatchObject({
      height: 68,
      paddingTop: 24,
      borderBottomWidth: 0.5,
      borderBottomColor: 'rgba(0,0,0,0.08)',
    });
    if (os === 'android') {
      const insetReset = view.children[2] as Node;
      expect((insetReset.props.value as () => number)()).toBe(0);
    }
  }
});

test('iOS fixed back relies on native leading reservation on updated hosts and guards centered title width on legacy OTA hosts', () => {
  const updated = load('ios', true, { reservesLeading: true, windowWidth: 402 }).exports.NavPage({
    title: 'Yuri 每日 Issue 评审与修复',
    headerRight: { type: 'Actions' } as never,
  }) as unknown as Node;
  expect(updated.props.headerTitle).toBeUndefined();
  expect(updated.props.title).toBe('Yuri 每日 Issue 评审与修复');

  const legacyWithActions = load('ios', true, { reservesLeading: false, windowWidth: 402 }).exports.NavPage({
    title: 'Yuri 每日 Issue 评审与修复',
    headerRight: { type: 'Actions' } as never,
  }) as unknown as Node;
  const legacyTitle = legacyWithActions.props.headerTitle as Node;
  expect(legacyTitle.type).toBe('View');
  expect(legacyTitle.props.style).toMatchObject({ maxWidth: 402 - 2 * (16 + 96) });
  const titleText = legacyTitle.children[0] as Node;
  expect(titleText.props.testID).toBe('navigation-header-title');
  expect(titleText.children).toEqual(['Yuri 每日 Issue 评审与修复']);

  const legacyWithoutActions = load('ios', true, { reservesLeading: false, windowWidth: 402 }).exports.NavPage({
    title: 'Yuri 每日 Issue 评审与修复',
  }) as unknown as Node;
  expect((legacyWithoutActions.props.headerTitle as Node).props.style).toMatchObject({ maxWidth: 402 - 2 * (16 + 56) });

  const customTitle = { type: 'CustomTitle' } as never;
  const legacyCustom = load('ios', true, { reservesLeading: false, windowWidth: 402 }).exports.NavPage({
    title: 'Ignored',
    headerTitle: customTitle,
  }) as unknown as Node;
  expect(legacyCustom.props.headerTitle).toBe(customTitle);
});
