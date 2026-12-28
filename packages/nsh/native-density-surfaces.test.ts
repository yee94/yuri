import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { nativeLayoutDensity, nativeSheetSpacing } from './native-density';
import { createSheetPresentation, systemSheetContentStyle, systemSheetOpeningDetents } from './sheet-presentation';
import { outerHeaderContentTop, outerHeaderHeight } from './outer-header-core';
import { worktreeFormLayout } from './projects-presentation';
import { nativeTypographyStyle } from './appearance-core';

const outerHeaderOverlap = (topInset?: number) => ({ marginTop: -outerHeaderHeight(topInset) });

type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
const root = path.dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
const jsx = (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({ type, props: props ?? {}, children });
function compile(source: string) {
  return ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx' } }).outputText;
}
function opening(file: string, tag: string, match: string | RegExp) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let result = '';
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(source) === tag && !result) {
      const text = node.getText(source);
      if (typeof match === 'string' ? !text.includes(match) : !match.test(text)) return;
      result = node.getText(source); if (ts.isJsxOpeningElement(node)) result = result.slice(0, -1) + '/>';
    }
    ts.forEachChild(node, visit);
  };
  visit(source); if (!result) throw new Error(`Missing ${file} ${tag} ${match}`);
  return result;
}
function render(source: string, environment: Record<string, unknown>) {
  const exports: { render?: () => Node } = {};
  vm.runInNewContext(compile(`exports.render = () => (${source});`), { exports, jsx, Scroll: 'Scroll', Input: 'Input', View: 'View', List: 'List', ...environment });
  return exports.render!();
}
function binding(file: string, name: string, environment: Record<string, unknown>, within?: string) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let initializer = '';
  const visit = (node: ts.Node) => {
    if (within && ts.isFunctionDeclaration(node) && node.name?.text !== within) return;
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name && node.initializer) initializer = node.initializer.getText(source);
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!initializer) throw new Error(`Missing ${file} binding ${name}`);
  return vm.runInNewContext(compile(`(${initializer})`), environment) as () => Record<string, unknown>;
}
function settingsControls(density: ReturnType<typeof nativeLayoutDensity>) {
  const exports = {} as typeof import('./settings-controls');
  const inert = (name: string) => () => { throw new Error('Unexpected settings-controls call: ' + name); };
  vm.runInNewContext(compile(read('settings-controls.tsx')), { exports, jsx, If: 'If', Each: 'Each', require(id: string) {
    if (id === 'nsh' || id === './appearance-colors') return { View: 'View', Text: 'Text', token: () => '#ffffffff', platform: { os: 'ios' }, colorScheme: () => 'light', reduceMotion: () => false, computed: (read: () => unknown) => read, effect: () => {}, untracked: <T>(read: () => T) => read(), cleanup: () => {}, signal: <T>(value: T) => Object.assign(() => value, { set(next: T) { value = next; } }) };
    if (id === 'nsh/base') return { Button: 'Button', Input: 'Input', Radio: 'Radio', RadioGroup: 'RadioGroup' };
    if (id === './native-select') return { NativeSelect: 'NativeSelect' };
    if (id === './native-switch') return { NativeSwitch: 'Switch' };
    if (id === './i18n') return { t: (key: string) => key };
    if (id === './state') return { app: {}, captureHostOperation: inert('captureHostOperation'), captureHostRequest: inert('captureHostRequest'), epoch: inert('epoch') };
    if (id === './settings-protocol') return { createSettingsTransaction: inert('createSettingsTransaction') };
    if (id === './appearance') return { nativeDensity: () => density, nativeAppearance: { current: () => undefined }, nativeChatTextStyle: () => ({}) };
    if (id === './Icon') return { Icon: 'Icon' };
    if (id === './error-notice') return { NativeToast: 'NativeToast' };
    if (id === './navigation-actions') return { navigationIconActionClass: () => '' };
    if (id === './navigation-inset') return { androidNavigationHeaderTopInset: () => 0 };
    if (id === './glass-surface') return { hasMacGlass: () => false };
    if (id === './desktop-theme') return {
      DESKTOP_BUTTON_ACTIVE_STYLE: {}, desktopButtonHoverStyle: () => ({}), desktopButtonStyle: () => ({}),
      desktopColorWithAlpha: (c: string) => c, desktopGlassActiveFill: () => 'transparent',
      desktopGlassDividerColor: () => 'transparent', desktopGlassHoverFill: () => 'transparent',
      desktopGlassInsetFill: () => 'transparent', desktopGlassSegmentThumbStyle: () => ({}),
      desktopGlassSegmentTrackStyle: () => ({}), desktopIconButtonHoverStyle: () => ({}),
      desktopIconButtonStyle: () => ({}), desktopPalette: () => ({ dark: false, foreground: '#000', mutedForeground: '#666', border: '#ccc', error: '#f00', success: '#0a0' }),
    };
    if (id === './kit' || id === './kit/store' || id === './kit/primitives' || id === './kit/scope') return {
      createInterval: inert('createInterval'), createPullToRefresh: inert('createPullToRefresh'),
      createScopeLane: inert('createScopeLane'), createStore: inert('createStore'),
      createTimeout: inert('createTimeout'), createToastSignal: (fn: () => unknown) => fn,
      queryClient: { invalidateQueries: () => {}, subscribe: () => () => {} },
    };
    throw new Error('Unexpected settings-controls dependency: ' + id);
  } });
  return exports;
}
const settingsPages = ['notification-settings', 'settings-usage', 'settings-quota-credentials', 'settings-projects', 'settings-preferences', 'settings-providers', 'settings-magic-prompts', 'settings-git', 'settings-about', 'settings-archive', 'settings-collections', 'settings-basics'];

describe('real Settings outer Scroll density props', () => {
  it.each([50, 100, 105, 200])('preserves Web custom-variable inset/section gap and original scroll/target callbacks at %s%%', padding => {
    const density = nativeLayoutDensity(padding), navigation = { onScroll: vi.fn() }, previewVisibility = { onScroll: vi.fn(), onViewportLayout: vi.fn() }, scroll = vi.fn();
    for (const file of settingsPages) {
      const source = opening(file + '.tsx', 'Scroll', /contentClass="p-5 gap-5 pb-10"|contentStyle=\{settingsPageContent\(/);
      const adopted = source.includes('contentStyle={settingsPageContent(');
      const node = render(source, { nativeDensity: () => density, settingsPageContent: () => density.settings.page, settingsPullToRefresh: () => ({}), refreshFromPull: () => { throw new Error('refreshFromPull must not run during render'); }, safeArea: () => ({ top: 0, bottom: 0, left: 0, right: 0 }), scroll, navigation, previewVisibility });
      const entity = file === 'settings-projects' || file === 'settings-providers', scale = Math.sqrt(padding / 100);
      expect(node.props.contentStyle).toEqual(adopted
        ? density.settings.page
        : { paddingHorizontal: entity ? 18 + 12 * scale : 18, paddingTop: 12 * scale, paddingBottom: entity ? 12 * scale : 24, gap: 20 });
      if (node.props.onScroll) {
        const event = { contentOffset: { y: 47 } };
        (node.props.onScroll as (event: unknown) => void)(event);
        expect(navigation.onScroll).toHaveBeenLastCalledWith(event);
        if (file === 'settings-preferences') {
          expect(previewVisibility.onScroll).toHaveBeenLastCalledWith(event);
          expect(node.props.onLayout).toBe(previewVisibility.onViewportLayout);
        }
      }
      if (node.props.ref && file !== 'settings-collections') expect(node.props.ref).toBe(scroll);
    }
  });

  it.each([0, 62])('Settings home keeps scroll overlap, initial content padding, and tab inset at a %s pt status bar inset', topInset => {
    const density = nativeLayoutDensity(100), props = { topInset, bottomInset: 29 };
    const source = opening('settings.tsx', 'Scroll', 'testID="settings-home-scroll"');
    for (const titleVisible of [true, false]) {
      const showTitle = () => titleVisible;
      const node = render(source, { nativeDensity: () => density, props, showTitle, outerHeaderContentTop, outerHeaderOverlap, androidNavigationHeaderTopInset: () => 0, headerCollapse: { onScroll: vi.fn() } });
      expect(node.props.style).toEqual(titleVisible ? { marginTop: -outerHeaderHeight(topInset) } : undefined);
      expect(node.props.contentStyle).toMatchObject({ paddingTop: titleVisible ? outerHeaderContentTop(topInset) : density.pages.settingsHome.paddingTop, paddingBottom: 69 });
    }
  });

  it('maps Settings fixed geometry to its real CSS definitions and var consumers', () => {
    const css = read('../ui/src/styles/settings.css'), mobile = read('../ui/src/styles/mobile.css');
    expect(css).toContain('--yuri-settings-section-stack-gap: 1.25rem;');
    expect(css).toContain('gap: var(--yuri-settings-section-stack-gap);');
    expect(mobile).toContain('--yuri-mobile-page-inline-inset: 1.125rem;');
    expect(read('../ui/src/components/views/SettingsView.tsx')).toContain('px-[var(--yuri-mobile-page-inline-inset)]');
    expect(mobile).toContain('padding: 0.75rem 0 calc(var(--yuri-mobile-dock-height) + 1.5rem);');
    expect(read('../ui/src/components/sections/providers/ProvidersPage.tsx')).toContain('yuri-settings-section-stack mx-auto w-full max-w-3xl p-3 sm:p-6 sm:pt-8');
  });
});

describe('real Bot/Task fields and list props', () => {
  it.each([50, 100, 105, 200])('ProjectDetail %s%% keeps its geometry refs/layout callback and exact form edit callback', padding => {
    const density = nativeLayoutDensity(padding), contentRef = {}, onContentLayout = vi.fn();
    const node = render(opening('projects.tsx', 'View', 'class="p-4 gap-4"'), { nativeDensity: () => density, androidNavigationHeaderTopInset: () => 0, scroll: { contentRef, onContentLayout } });
    expect(node.props.ref).toBe(contentRef); expect(node.props.onLayout).toBe(onContentLayout);
    expect(node.props.style).toEqual({ padding: 16 * density.scale, gap: 16 * density.scale });
    const editBranch = vi.fn(), touched = { set: vi.fn() };
    const fields = 'projects-worktree-fields.tsx';
    const formLayout = binding(fields, 'formLayout', { worktreeFormLayout, nativeDensity: () => density });
    const inputStyle = binding(fields, 'inputStyle', { formLayout, nativeChatTextStyle: () => nativeTypographyStyle(null, 'markdown') });
    const input = render(opening(fields, 'Input', 'testID="projects-worktree-branch"'), { inputStyle, formLayout, nativeDensity: () => density, field: 'existing-field', branch: () => 'prior', worktreeEditingDisabled: () => false, form: { editBranch, touched }, t: (key: string) => key });
    expect(input.props.value).toBe('prior'); expect(input.props.autoCorrect).toBe(false);
    (input.props.onChange as (event: unknown) => void)({ value: 'feature/new' });
    expect(editBranch).toHaveBeenCalledExactlyOnceWith('feature/new');
    const editFolder = vi.fn();
    const folder = render(opening(fields, 'Input', 'testID="projects-worktree-folder"'), { inputStyle, formLayout, selectedFolder: () => 'prior-folder', worktreeEditingDisabled: () => false, form: { editFolder, touched }, t: (key: string) => key });
    expect(folder.props.value).toBe('prior-folder'); expect(folder.props.autoCorrect).toBe(false);
    (folder.props.onChange as (event: { value: string }) => void)({ value: 'new-folder' });
    expect(editFolder).toHaveBeenCalledExactlyOnceWith('new-folder');
    for (const field of [input, folder]) {
      const style = field.props.style as { minHeight: number }, hitSlop = field.props.hitSlop as { top: number; bottom: number; left: number; right: number };
      expect(style.minHeight).toBe(36);
      expect(hitSlop).toEqual({ top: 4, bottom: 4, left: 0, right: 0 });
      expect(style.minHeight + hitSlop.top + hitSlop.bottom).toBeGreaterThanOrEqual(44);
      const layout = worktreeFormLayout(density.scale);
      expect(hitSlop.top).toBeLessThanOrEqual(layout.group.gap);
      expect(hitSlop.top + hitSlop.bottom).toBeLessThanOrEqual(layout.fields.gap);
      (field.props.onBlur as () => void)();
    }
    expect(touched.set).toHaveBeenCalledTimes(2); expect(touched.set).toHaveBeenLastCalledWith(true);
  });

  it.each([50, 100, 105, 200])('keeps fields, exact edit callbacks, list keys/rows/ref and prior reader at %s%%', padding => {
    const density = nativeLayoutDensity(padding), { SettingsTextInput } = settingsControls(density);
    // Render through the shared SettingsTextInput to reach the real Input.
    for (const [id, signalName] of [['features-bot-name', 'name'], ['features-task-name', 'name'], ['features-timezone', 'timezone'], ['features-cron', 'cron']]) {
      let value = 'original'; const set = vi.fn((next: string) => { value = next; });
      const element = render(opening('features.tsx', 'SettingsTextInput', `testID="${id}"`), { SettingsTextInput, [signalName]: Object.assign(() => value, { set }), disabled: () => false, t: (key: string) => key });
      const node = (element.type as (props: Node['props']) => Node)(element.props);
      expect(node.props.value).toBe('original'); expect(node.props.testID).toBe(id);
      // SETTINGS-DESIGN.md specifies a compact 36pt baseline for SettingsTextInput.
      expect((node.props.style as { minHeight: number }).minHeight).toBe(density.settings.control.minHeight);
      (node.props.onChange as (event: unknown) => void)({ value: '编辑中' }); expect(set).toHaveBeenCalledExactlyOnceWith('编辑中');
    }
    const rows = [{ id: 'run-b' }, { id: 'run-a' }], load = vi.fn(), reader = { runs: () => rows, loading: () => false, load };
    const pullRefreshing = Object.assign(() => false, { set: vi.fn() });
    const pull = binding('schedules.tsx', 'pull', { active: () => true, history: reader, pullRefreshing }, 'History');
    const node = render(opening('schedules.tsx', 'List', 'testID="scheduled-history"'), { nativeDensity: () => density, history: reader, useNativeRefresh: () => true, pullRefreshing, pull, loadMore: vi.fn(), props: { bottomInset: 29 }, View: 'View', If: 'If', Text: 'Text', Button: 'Button', action: 'action', t: (key: string) => key });
    expect(node.props.each).toBe(rows); expect(rows.map(node.props.keyExtractor as (row: { id: string }) => string)).toEqual(['run-b', 'run-a']);
    expect((node.props.contentStyle as { paddingBottom: number }).paddingBottom).toBeCloseTo(29 + 32 * density.scale);
    (node.props.onRefresh as () => void)(); expect(load).toHaveBeenCalledOnce(); expect(node.props.each).toBe(rows);
  });
});

describe('real NativeSheet decoration and presentation', () => {
  it.each([50, 100, 105, 200])('scales only approved class spacing at %s%% and preserves the system owner/callbacks', padding => {
    const exports = {} as typeof import('./native-sheet');
    const signal = <T>(value: T) => Object.assign(() => value, { set(next: T) { value = next; } });
    vm.runInNewContext(compile(read('native-sheet.tsx')), { exports, jsx, Each: 'Each', require(id: string) {
      if (id === 'nsh' || id === './appearance-colors') return { View: 'View', platform: { os: 'ios' }, colorScheme: () => 'light', token: (name: string) => name, signal, nativeComponent: () => 'Presentation', windowSize: () => ({ width: 390, height: 844 }), effect: (work: () => void) => work(), cleanup: () => {}, untracked: (work: () => void) => work(), keymap: { bind: () => () => {} } };
      if (id === 'nsh/base') return { Dialog: 'Dialog', Sheet: 'Sheet' };
      if (id === './sheet-presentation') return { createSheetPresentation, systemSheetContentStyle, systemSheetOpeningDetents, systemSheetPreferredWidth: () => 0 };
      if (id === './wide-layout') return { PaneSizeProvider: 'PaneSizeProvider', wideLayout: () => false, wideSheetFrame: () => ({ width: 390 }) };
      if (id === './appearance') return { nativeDensity: () => nativeLayoutDensity(padding) };
      if (id === './native-density') return { nativeSheetSpacing };
      if (id === './navigation-inset') return { AndroidNavigationHeaderInsetProvider: (p: { children?: unknown }) => p.children, AndroidNavigationSheetProvider: (p: { children?: unknown }) => p.children };
      if (id === './confirm-dialog') return { NativeConfirmDialogHost: 'NativeConfirmDialogHost' };
      if (id === './i18n') return { t: (key: string) => key };
      if (id === './desktop-theme') return {};
      throw new Error(id);
    } });
    const onOpen = vi.fn(), onClose = vi.fn(), change = vi.fn(), child = { identity: 'same-input-owner' };
    const tree = exports.NativeSheet({ open: true, popupClass: 'bg-card rounded-t-3xl p-5 gap-3', popupStyle: { height: 480, marginBottom: 79, width: 390, paddingBottom: 'env(safe-area-inset-bottom)' }, children: child as never, detents: [.4, .9], onOpen, onClose, onOpenChange: change }) as Node;
    expect(tree.props.of).toEqual([1]);
    const dialog = (tree.children[0] as (generation: () => number) => Node)(() => 1), registration = dialog.children[0] as Node, content = dialog.children[1] as Node;
    const styles = Object.assign({}, ...(content.props.style as unknown[])) as Record<string, unknown>;
    expect(styles.padding).toBeCloseTo(20 * Math.sqrt(padding / 100)); expect(styles.gap).toBeCloseTo(12 * Math.sqrt(padding / 100));
    expect(styles.paddingTop).toBe(12);
    expect(styles.width).toBe(390); expect(styles.paddingBottom).toBe('env(safe-area-inset-bottom)');
    expect(styles).not.toHaveProperty('height'); expect(styles).not.toHaveProperty('marginBottom'); expect(styles).not.toHaveProperty('borderRadius');
    expect((content.children[0] as Node).children).toEqual([child]); expect(registration.props.detents).toEqual([.4, .9]); expect(dialog.props.presentation).toBe('pageSheet');
    (registration.props.onOpened as (event: unknown) => void)({ generation: 1 }); expect(onOpen).toHaveBeenCalledOnce();
    (registration.props.onDismissed as (event: unknown) => void)({ generation: 1, interactive: true });
    expect(change).toHaveBeenCalledExactlyOnceWith({ open: false, reason: 'swipe' }); expect(onClose).toHaveBeenCalledOnce();
  });

  it('uses a closed rem utility map and never interprets arbitrary px, var, calc, font, radius or system geometry', () => {
    const density = nativeLayoutDensity(200);
    const styles = nativeSheetSpacing('p-5 gap-3 p-[20px] px-[var(--inset)] pb-[calc(env(safe-area-inset-bottom)+2rem)] rounded-3xl text-lg h-[80%]', density);
    expect(styles).toEqual([{ padding: 20 * Math.sqrt(2) }, { gap: 12 * Math.sqrt(2) }]);
  });

  it.each([false, true])('preserves Android panel layout with reduced motion %s', reduced => {
    const exports = {} as typeof import('./native-sheet');
    const signal = <T>(value: T) => Object.assign(() => value, { set(next: T) { value = next; } });
    const pending = new Map<number, () => void>();
    let nextFrame = 0, dispose = () => {};
    vm.runInNewContext(compile(read('native-sheet.tsx')), {
      exports, jsx, If: 'If',
      requestAnimationFrame: (callback: () => void) => { pending.set(++nextFrame, callback); return nextFrame; },
      cancelAnimationFrame: (frame: number) => pending.delete(frame),
      require(id: string) {
        if (id === 'nsh' || id === './appearance-colors') return { View: 'View', platform: { os: 'android' }, colorScheme: () => 'light', token: (name: string) => name, signal, nativeComponent: () => 'Presentation', windowSize: () => ({ width: 390, height: 844 }), reduceMotion: () => reduced, cleanup: (callback: () => void) => { dispose = callback; } };
        if (id === 'nsh/base') return { Sheet: 'Sheet' };
        if (id === './appearance') return { nativeDensity: () => nativeLayoutDensity(100) };
        if (id === './native-density') return { nativeSheetSpacing };
        if (id === './navigation-inset') return { AndroidNavigationHeaderInsetProvider: 'InsetProvider', AndroidNavigationSheetProvider: 'SheetProvider' };
        if (id === './sheet-presentation') return { wideSheetPopupStyle: () => undefined };
        if (id === './wide-layout') return { PaneSizeProvider: 'PaneSizeProvider', wideLayout: () => false, wideSheetFrame: () => ({ width: 390 }) };
        if (id === './confirm-dialog') return { NativeConfirmDialogHost: 'NativeConfirmDialogHost' };
        if (id === './i18n') return { t: (key: string) => key };
        if (id === './desktop-theme') return {};
        throw new Error(id);
      },
    });
    const child = { type: 'content' }, footer = { type: 'footer' }, onOpen = vi.fn(), onClose = vi.fn();
    const wrapped = exports.NativeSheet({ open: true, detents: [.72, .98], popupStyle: { opacity: .7 }, children: child as never, footer: footer as never, onOpen, onClose }) as Node;
    const sheet = (wrapped.type as (props: Node['props']) => Node)(wrapped.props);
    expect(sheet.props.detents).toEqual([{ fraction: .72 }, { fraction: .98 }]);
    expect(sheet.props).toMatchObject({ grabber: true, grabberStyle: { width: 44, height: 6, marginVertical: 8 }, closeOnSwipe: true });
    const protectedSheet = (wrapped.type as (props: Node['props']) => Node)({ open: true, closeOnSwipe: false });
    expect(protectedSheet.props).toMatchObject({ grabber: true, closeOnSwipe: false });
    expect(sheet.props.footer).toBe(footer);
    expect(sheet.props.onOpen).toBe(onOpen); expect(sheet.props.onClose).toBe(onClose);
    const [surfaceStyle, callerStyle, _wideStyle, edgeReset, revealStyle] = sheet.props.popupStyle as [Record<string, unknown>, Record<string, unknown>, unknown, Record<string, unknown>, unknown];
    expect(surfaceStyle).toMatchObject({ borderTopLeftRadius: 28, borderTopRightRadius: 28, borderTopWidth: 0.5, glassEffect: 'none', backdropFilter: 'none' });
    expect(surfaceStyle.borderCurve).toBeUndefined();
    expect(surfaceStyle.boxShadow).toBeUndefined();
    expect(callerStyle).toEqual({ opacity: .7 });
    expect(edgeReset).toEqual({ borderLeftWidth: 0, borderRightWidth: 0, borderBottomWidth: 0 });
    expect(revealStyle).toEqual(reduced ? undefined : { opacity: 0, pointerEvents: 'none' });
    expect(sheet.props.backdropClass).toBeUndefined();
    expect(sheet.props.backdropStyle).toEqual({ backgroundColor: 'rgb(0 0 0 / 0.36)' });
    const roundedSheet = (wrapped.type as (props: Node['props']) => Node)({ open: true, popupClass: 'bg-background rounded-t-3xl p-4', backdropClass: 'bg-background/50' });
    expect(roundedSheet.props.popupClass).toBe('bg-background p-4');
    expect(roundedSheet.props.backdropClass).toBeUndefined();
    expect(roundedSheet.props.backdropStyle).toEqual({ backgroundColor: 'rgb(0 0 0 / 0.36)' });
    expect((((sheet.children[1] as Node).children[0] as Node).children[0] as Node).children[0]).toBe(child);
    const probe = (sheet.children[0] as Node).children[0] as Node;
    const view = (probe.type as (props: Node['props']) => Node)(probe.props);
    expect(view.props.style).toMatchObject({ position: 'absolute', pointerEvents: 'none' });
    const layout = view.props.onLayout as () => void;
    layout(); layout();
    expect(pending.size).toBe(1);
    dispose(); expect(pending.size).toBe(0);
  });
});
