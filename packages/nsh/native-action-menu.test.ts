import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { contentSheetDetentFraction } from './sheet-presentation';

const root = path.dirname(fileURLToPath(import.meta.url));
type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function transpile(filename: string) {
  return ts.transpileModule(readFileSync(path.join(root, filename), 'utf8'), {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'jsx',
      jsxFragmentFactory: 'Fragment',
    },
  }).outputText;
}

const nativeActionMenuCode = transpile('native-action-menu.tsx');

function loadActionMenu(options: { os?: 'ios' | 'android' | 'macos' | 'windows'; desktop?: boolean; scheme?: 'light' | 'dark'; version?: string; androidGlass?: boolean; menuMorph?: boolean } = {}) {
  const platform = { os: options.os ?? (options.desktop ? 'macos' : 'ios'), desktop: options.desktop ?? false, version: options.version ?? '0.0' };
  const scheme = options.scheme ?? 'dark';
  const cleanups: Array<() => void> = [];
  const windowStack: string[] = [];
  const runInWindow = <T,>(id: string, fn: () => T): T => {
    windowStack.push(id);
    try {
      return fn();
    } finally {
      windowStack.pop();
    }
  };
  const desktopState = { currentDesktopWindowId: () => windowStack.at(-1) ?? 'main' };
  const haptics = vi.fn();
  const jsx = (type: unknown, props: Node['props'] | null, ...children: unknown[]): Node => ({
    type,
    props: props ?? {},
    children: children.flat(),
  });

  const signal = <T,>(initial: T) => {
    let value = initial;
    const read = (() => value) as { (): T; set: (next: T) => void };
    read.set = (next: T) => {
      value = next;
    };
    return read;
  };

  const nsh = {
    cleanup: (fn: () => void) => cleanups.push(fn),
    colorScheme: () => scheme,
    computed: <T,>(fn: () => T) => fn,
    effect: (fn: () => void) => fn(),
    platform,
    safeArea: () => ({ top: 44, bottom: 34, left: 0, right: 0 }),
    Scroll: 'Scroll',
    signal,
    Text: 'Text',
    token: (name: string) => `token(${name})`,
    untracked: <T,>(fn: () => T) => fn(),
    View: 'View',
    windowSize: () => ({ width: 390, height: 844 }),
  };

  const nshBase = {
    Button: 'Button',
    Menu: 'Menu',
    MenuButton: 'MenuButton',
    MenuItem: 'MenuItem',
    Popover: 'Popover',
  };

  const nshMobile = {
    Haptics: { impact: haptics },
  };

  const mod: { exports: Record<string, unknown> } = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    jsx,
    Fragment: 'Fragment',
    If: 'If',
    Each: 'Each',
    require: (id: string) => {
      if (id === 'nsh' || id === './appearance-colors') return nsh;
      if (id === 'nsh/base') return nshBase;
      if (id === 'nsh/mobile') return nshMobile;
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './i18n') return { t: (key: string) => key };
      if (id === './desktop-state') return desktopState;
      if (id === './native-sheet') return { androidSheetGrabberHeight: 24, NativeSheet: 'NativeSheet' };
      if (id === './sheet-presentation') return { contentSheetDetentFraction };
      if (id === './glass-surface') return {
        androidGlass: () => options.androidGlass === true,
        androidGlassMotion: () => options.androidGlass === true,
        androidMenuMorph: () => options.menuMorph === true,
        androidMenuSurface: () => ({ glassEffect: 'regular', glassTintColor: 'transparent' }),
      };
      if (id === './mobile-press-motion') return { mobilePressTransition: () => ({}), mobilePressActiveStyle: () => ({}) };
      if (id === './desktop-theme') {
        return {
          DESKTOP_GLASS_POPOVER_FADE_STYLE: { opacity: 0 },
          DESKTOP_GLASS_POPOVER_TRANSITION: { transitionDuration: '120ms' },
          desktopGlassActiveFill: () => 'rgba(255,255,255,0.12)',
          desktopGlassDividerColor: () => 'rgba(255,255,255,0.1)',
          desktopGlassHoverFill: () => 'rgba(255,255,255,0.08)',
          desktopGlassPopoverStyle: (radius: number) => ({ borderRadius: radius }),
          desktopPalette: () => ({ foreground: '#ffffff', error: '#ff4d4f' }),
        };
      }
      throw new Error(`Unexpected require: ${id}`);
    },
  };

  vm.runInNewContext(nativeActionMenuCode, sandbox, { filename: 'native-action-menu.tsx' });

  return {
    ...(mod.exports as {
      supportsAnchoredActionMenu: () => boolean;
      groupActionMenuItems: (items: readonly Record<string, unknown>[]) => Array<Array<Record<string, unknown>>>;
      actionSheetContentHeight: (items: readonly Record<string, unknown>[]) => number;
      showNativeActionSheet: (opts: Record<string, unknown>) => Promise<{ action: string | null }>;
      hasNativeActionSheet: () => boolean;
      NativeActionSheetHost: () => Node;
      NativeActionMenuButton: (props: Record<string, unknown>) => Node;
    }),
    cleanups,
    haptics,
    runInWindow,
  };
}

function renderTree(node: unknown): Node[] {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(renderTree);
  const el = node as Node;
  if (el.type === 'If') {
    const cond = el.props.when;
    if (!cond) return [];
    return el.children.flatMap(child => (typeof child === 'function' ? renderTree(child(() => cond)) : renderTree(child)));
  }
  if (el.type === 'Each') {
    const items = (el.props.of as unknown[]) ?? [];
    return items.flatMap((item, index) =>
      el.children.flatMap(child => (typeof child === 'function' ? renderTree(child(() => item, () => index)) : renderTree(child))),
    );
  }
  const expandedChildren = el.children.flatMap(renderTree);
  return [{ ...el, children: expandedChildren }];
}

function findNodes(nodes: Node[], predicate: (node: Node) => boolean): Node[] {
  const out: Node[] = [];
  for (const node of nodes) {
    if (predicate(node)) out.push(node);
    if (node.props.trigger && typeof node.props.trigger === 'object') {
      out.push(...findNodes(renderTree(node.props.trigger), predicate));
    }
    out.push(...findNodes(node.children as Node[], predicate));
  }
  return out;
}

function collectProductionSourceFiles(dir: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith('.') || entry === 'tests' || entry === 'ios' || entry === 'android' || entry === 'desktop' || entry === 'scripts' || entry === 'node_modules') {
      continue;
    }
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      result.push(...collectProductionSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry) && !entry.includes('.test.')) {
      result.push(full);
    }
  }
  return result;
}

describe('native-action-menu', () => {
  it('groups standard actions separately from destructive and separated actions', () => {
    const mod = loadActionMenu({ desktop: false });
    const groups = mod.groupActionMenuItems([
      { id: 'run', label: 'Run now', icon: 'play' },
      { id: 'history', label: 'History', icon: 'history' },
      { id: 'pause', label: 'Pause', icon: 'pause' },
      { id: 'edit', label: 'Edit', icon: 'edit' },
      { id: 'delete', label: 'Delete', icon: 'delete-bin', role: 'destructive' },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0].map(i => i.id)).toEqual(['run', 'history', 'pause', 'edit']);
    expect(groups[1].map(i => i.id)).toEqual(['delete']);
  });

  it('computes half-sheet height consistently for iOS and Android', () => {
    const ios = loadActionMenu({ os: 'ios', desktop: false });
    const android = loadActionMenu({ os: 'android', desktop: false });
    const items = [
      { id: 'run', label: 'Run' },
      { id: 'delete', label: 'Delete', role: 'destructive' },
    ];
    // iOS grabber=16, Android grabber=24 => 8pt difference
    expect(android.actionSheetContentHeight(items) - ios.actionSheetContentHeight(items)).toBe(8);
  });

  it('renders an anchored Menu + MenuItem dropdown button on PC Desktop', () => {
    const mod = loadActionMenu({ os: 'macos', desktop: true });
    expect(mod.supportsAnchoredActionMenu()).toBe(true);
    const onSelect = vi.fn();
    const onOpenChange = vi.fn();
    const tree = renderTree(
      mod.NativeActionMenuButton({
        testID: 'task-more',
        title: 'Daily task',
        accessibilityLabel: 'More actions',
        items: [
          { id: 'run', label: 'Run now', icon: 'play' },
          { id: 'pause', label: 'Pause', icon: 'pause', disabled: true },
          { id: 'delete', label: 'Delete', icon: 'delete-bin', role: 'destructive' },
        ],
        onSelect,
        onOpenChange,
      }),
    );

    const menus = findNodes(tree, n => n.type === 'Menu');
    expect(menus).toHaveLength(1);
    const trigger = findNodes(renderTree(menus[0].props.trigger), n => n.props.testID === 'task-more');
    expect(trigger).toHaveLength(1);
    expect(trigger[0].type).toBe('Button');

    const menuItems = findNodes(tree, n => n.type === 'MenuItem');
    expect(menuItems.map(i => i.props.testID)).toEqual([
      'task-more-item-run',
      'task-more-item-pause',
      'task-more-item-delete',
    ]);

    // Selecting enabled item dispatches onSelect without opening mobile half-sheet
    (menuItems[0].props.onSelect as () => void)();
    expect(onSelect).toHaveBeenCalledWith('run');
    expect(mod.hasNativeActionSheet()).toBe(false);

    // Selecting disabled item is ignored
    (menuItems[1].props.onSelect as () => void)();
    expect(onSelect).toHaveBeenCalledTimes(1);

    // Forwarding open-state changes keeps hover action bars mounted on desktop
    (menus[0].props.onOpenChange as (e: { open: boolean }) => void)({ open: true });
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  it('opens a NativeSheet half-sheet on Mobile and settles after NativeSheet onClose', async () => {
    const mod = loadActionMenu({ os: 'ios', desktop: false });

    const onSelect = vi.fn();
    const onOpenChange = vi.fn();
    const buttonTree = renderTree(
      mod.NativeActionMenuButton({
        testID: 'task-more',
        title: 'Daily task',
        accessibilityLabel: 'More actions',
        items: [
          { id: 'run', label: 'Run now', icon: 'play' },
          { id: 'pause', label: 'Pause', icon: 'pause', disabled: true },
          { id: 'delete', label: 'Delete', icon: 'delete-bin', role: 'destructive' },
        ],
        onSelect,
        onOpenChange,
      }),
    );

    // Mobile renders Button directly, not Desktop Menu
    expect(findNodes(buttonTree, n => n.type === 'Menu')).toHaveLength(0);
    const trigger = findNodes(buttonTree, n => n.type === 'Button' && n.props.testID === 'task-more')[0];
    expect(trigger).toBeDefined();

    // Pressing opens the half-sheet
    (trigger.props.onPress as () => void)();
    expect(onOpenChange).toHaveBeenCalledWith(true);
    expect(mod.hasNativeActionSheet()).toBe(true);

    // Render host once the request is queued (React-JSX test harness evaluates props eagerly per render)
    const host = mod.NativeActionSheetHost();
    const openNodes = renderTree(host);
    const sheet = findNodes(openNodes, n => n.type === 'NativeSheet')[0];
    expect(sheet).toBeDefined();
    expect(sheet.props.open).toBe(true);
    expect(sheet.props.closeOnSwipe).toBe(true);
    expect(sheet.props.viewportDetents).toBe(true);
    expect(Array.isArray(sheet.props.detents)).toBe(true);
    expect((sheet.props.detents as number[])[0]).toBeCloseTo(
      mod.actionSheetContentHeight([
        { id: 'run', label: 'Run now', icon: 'play' },
        { id: 'pause', label: 'Pause', icon: 'pause', disabled: true },
        { id: 'delete', label: 'Delete', icon: 'delete-bin', role: 'destructive' },
      ]) / 844,
      5,
    );

    // Disabled item does nothing
    const disabledOption = findNodes(openNodes, n => n.props.testID === 'task-more-sheet-option-pause')[0];
    (disabledOption.props.onPress as () => void)();
    expect(mod.haptics).not.toHaveBeenCalled();

    // Selecting 'delete' starts sheet close animation and waits for onClose before calling onSelect
    const deleteOption = findNodes(openNodes, n => n.props.testID === 'task-more-sheet-option-delete')[0];
    (deleteOption.props.onPress as () => void)();
    expect(mod.haptics).toHaveBeenCalledWith('light');
    expect(onSelect).not.toHaveBeenCalled();

    const closingSheet = findNodes(renderTree(host), n => n.type === 'NativeSheet')[0];
    expect(closingSheet.props.open).toBe(false);

    // NativeSheet finishes dismiss animation and fires onClose
    (closingSheet.props.onClose as () => void)();
    await Promise.resolve();
    await Promise.resolve();

    expect(onSelect).toHaveBeenCalledWith('delete');
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(mod.hasNativeActionSheet()).toBe(false);
  });

  it('uses NativeSheet half-sheet instead of MenuButton on real iOS (phone and iPad)', async () => {
    const mod = loadActionMenu({ os: 'ios', desktop: false, version: '26.0' });
    expect(mod.supportsAnchoredActionMenu()).toBe(false);
    const onSelect = vi.fn();
    const tree = renderTree(
      mod.NativeActionMenuButton({
        testID: 'session-more',
        title: 'Session',
        accessibilityLabel: 'Session actions',
        items: [
          { id: 'rename', label: 'Rename', icon: 'edit' },
          { id: 'pin', label: 'Pin', icon: 'pushpin' },
          { id: 'delete', label: 'Delete', icon: 'delete-bin', role: 'destructive' },
        ],
        onSelect,
      }),
    );

    expect(findNodes(tree, n => n.type === 'MenuButton')).toHaveLength(0);
    expect(findNodes(tree, n => n.type === 'Popover')).toHaveLength(0);
    const trigger = findNodes(tree, n => n.type === 'Button' && n.props.testID === 'session-more')[0];
    expect(trigger).toBeDefined();

    (trigger.props.onPress as () => void)();
    expect(mod.hasNativeActionSheet()).toBe(true);

    const host = mod.NativeActionSheetHost();
    const openNodes = renderTree(host);
    const deleteOption = findNodes(openNodes, n => n.props.testID === 'session-more-sheet-option-delete')[0];
    expect(deleteOption).toBeDefined();
    (deleteOption.props.onPress as () => void)();
    const closingSheet = findNodes(renderTree(host), n => n.type === 'NativeSheet')[0];
    (closingSheet.props.onClose as () => void)();
    await Promise.resolve();
    await Promise.resolve();

    expect(onSelect).toHaveBeenCalledWith('delete');
    expect(mod.hasNativeActionSheet()).toBe(false);
  });

  it('uses NativeSheet half-sheet instead of Popover on Android glass devices without menu glass on group cards', async () => {
    const mod = loadActionMenu({ os: 'android', desktop: false, androidGlass: true, menuMorph: true });
    expect(mod.supportsAnchoredActionMenu()).toBe(false);
    const onSelect = vi.fn();
    const tree = renderTree(
      mod.NativeActionMenuButton({
        testID: 'session-more',
        title: 'Session',
        accessibilityLabel: 'Session actions',
        items: [
          { id: 'rename', label: 'Rename', icon: 'edit' },
          { id: 'delete', label: 'Delete', icon: 'delete-bin', role: 'destructive' },
        ],
        onSelect,
      }),
    );

    expect(findNodes(tree, n => n.type === 'Popover')).toHaveLength(0);
    expect(findNodes(tree, n => n.type === 'MenuButton')).toHaveLength(0);
    const trigger = findNodes(tree, n => n.type === 'Button' && n.props.testID === 'session-more')[0];
    expect(trigger).toBeDefined();

    (trigger.props.onPress as () => void)();
    expect(mod.hasNativeActionSheet()).toBe(true);

    const host = mod.NativeActionSheetHost();
    const openNodes = renderTree(host);
    const sheet = findNodes(openNodes, n => n.type === 'NativeSheet')[0];
    expect(sheet).toBeDefined();
    const groupViews = findNodes(openNodes, n => n.type === 'View' && typeof n.props.class === 'string' && n.props.class.includes('rounded-2xl'));
    expect(groupViews).toHaveLength(2);
    for (const view of groupViews) {
      expect(view.props.style).toBeUndefined();
    }

    const renameOption = findNodes(openNodes, n => n.props.testID === 'session-more-sheet-option-rename')[0];
    (renameOption.props.onPress as () => void)();
    const closingSheet = findNodes(renderTree(host), n => n.type === 'NativeSheet')[0];
    (closingSheet.props.onClose as () => void)();
    await Promise.resolve();
    await Promise.resolve();

    expect(onSelect).toHaveBeenCalledWith('rename');
    expect(mod.hasNativeActionSheet()).toBe(false);
  });

  it('resolves null on cancel/backdrop dismiss and on last host unmount', async () => {
    const mod = loadActionMenu({ os: 'ios', desktop: false });

    const first = mod.showNativeActionSheet({
      title: 'Actions',
      items: [{ id: 'edit', label: 'Edit', icon: 'edit' }],
    });
    const host = mod.NativeActionSheetHost();
    const sheet = findNodes(renderTree(host), n => n.type === 'NativeSheet')[0];
    (sheet.props.onCancel as () => void)();
    (sheet.props.onClose as () => void)();
    await expect(first).resolves.toEqual({ action: null });

    const second = mod.showNativeActionSheet({
      title: 'Pending on unmount',
      items: [{ id: 'edit', label: 'Edit', icon: 'edit' }],
    });
    for (const fn of mod.cleanups) fn();
    await expect(second).resolves.toEqual({ action: null });
  });

  it('routes desktop action sheets to the originating window host with same-window FIFO and scoped status', async () => {
    const mod = loadActionMenu({ os: 'macos', desktop: true });
    const local = mod.runInWindow('main', () => mod.showNativeActionSheet({
      title: 'Local actions',
      testID: 'local-sheet',
      items: [{ id: 'local-edit', label: 'Edit' }],
    }));
    const relayFirst = mod.runInWindow('main-2', () => mod.showNativeActionSheet({
      title: 'Relay first',
      testID: 'relay-first-sheet',
      items: [{ id: 'relay-first-edit', label: 'Edit' }],
    }));
    const relaySecond = mod.runInWindow('main-2', () => mod.showNativeActionSheet({
      title: 'Relay second',
      testID: 'relay-second-sheet',
      items: [{ id: 'relay-second-edit', label: 'Edit' }],
    }));

    expect(mod.runInWindow('main', () => mod.hasNativeActionSheet())).toBe(true);
    expect(mod.runInWindow('main-2', () => mod.hasNativeActionSheet())).toBe(true);
    expect(mod.runInWindow('main-3', () => mod.hasNativeActionSheet())).toBe(false);
    expect(mod.hasNativeActionSheet('main-2')).toBe(true);
    expect(mod.hasNativeActionSheet('main-3')).toBe(false);

    const localHost = mod.runInWindow('main', () => mod.NativeActionSheetHost());
    const relayHost = mod.runInWindow('main-2', () => mod.NativeActionSheetHost());
    const localOpen = renderTree(localHost);
    const relayOpen = renderTree(relayHost);
    expect(findNodes(localOpen, n => n.props.testID === 'local-sheet-option-local-edit')).toHaveLength(1);
    expect(findNodes(localOpen, n => n.props.testID === 'relay-first-sheet-option-relay-first-edit')).toHaveLength(0);
    expect(findNodes(relayOpen, n => n.props.testID === 'relay-first-sheet-option-relay-first-edit')).toHaveLength(1);
    expect(findNodes(relayOpen, n => n.props.testID === 'local-sheet-option-local-edit')).toHaveLength(0);

    let localResolved = false;
    void local.then(() => { localResolved = true; });
    const localSheet = findNodes(localOpen, n => n.type === 'NativeSheet')[0];
    (localSheet.props.onCancel as () => void)();
    const localClosing = findNodes(renderTree(localHost), n => n.type === 'NativeSheet')[0];
    expect(localClosing.props.open).toBe(false);
    (localClosing.props.onClose as () => void)();
    await expect(local).resolves.toEqual({ action: null });
    await Promise.resolve();
    expect(mod.hasNativeActionSheet('main')).toBe(false);
    expect(mod.hasNativeActionSheet('main-2')).toBe(true);

    const relaySheet = findNodes(relayOpen, n => n.type === 'NativeSheet')[0];
    const relayFirstOption = findNodes(relayOpen, n => n.props.testID === 'relay-first-sheet-option-relay-first-edit')[0];
    (relayFirstOption.props.onPress as () => void)();
    (relaySheet.props.onClose as () => void)();
    await expect(relayFirst).resolves.toEqual({ action: 'relay-first-edit' });
    expect(localResolved).toBe(true);

    const relayNext = renderTree(mod.runInWindow('main-2', () => mod.NativeActionSheetHost()));
    const relaySecondSheet = findNodes(relayNext, n => n.type === 'NativeSheet')[0];
    expect(findNodes(relayNext, n => n.props.testID === 'relay-second-sheet-option-relay-second-edit')).toHaveLength(1);
    const relaySecondOption = findNodes(relayNext, n => n.props.testID === 'relay-second-sheet-option-relay-second-edit')[0];
    (relaySecondOption.props.onPress as () => void)();
    (relaySecondSheet.props.onClose as () => void)();
    await expect(relaySecond).resolves.toEqual({ action: 'relay-second-edit' });
    expect(mod.hasNativeActionSheet('main-2')).toBe(false);
  });

  it('resolves pending sheets only for the window whose last host unmounts', async () => {
    const mod = loadActionMenu({ os: 'macos', desktop: true });
    const local = mod.runInWindow('main', () => mod.showNativeActionSheet({
      title: 'Local pending',
      items: [{ id: 'edit', label: 'Edit' }],
    }));
    const relay = mod.runInWindow('main-2', () => mod.showNativeActionSheet({
      title: 'Relay pending',
      items: [{ id: 'edit', label: 'Edit' }],
    }));
    mod.runInWindow('main', () => mod.NativeActionSheetHost());
    const beforeRelay = mod.cleanups.length;
    mod.runInWindow('main-2', () => mod.NativeActionSheetHost());
    const relayCleanups = mod.cleanups.slice(beforeRelay);

    let localResolved = false;
    void local.then(() => { localResolved = true; });
    for (const fn of relayCleanups) fn();
    await expect(relay).resolves.toEqual({ action: null });
    await Promise.resolve();
    expect(localResolved).toBe(false);
    expect(mod.hasNativeActionSheet('main')).toBe(true);
    expect(mod.hasNativeActionSheet('main-2')).toBe(false);
  });

  it('bans OS AlertDialog actionSheet presentation across all production NSH sources', () => {
    const files = collectProductionSourceFiles(root);
    expect(files.length).toBeGreaterThan(20);
    const offenders: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      if (/presentation\s*:\s*['"`]actionSheet['"`]/.test(content) || /\bAlertDialog\.show\([\s\S]{0,240}actionSheet/.test(content)) {
        offenders.push(path.relative(root, file));
      }
    }
    expect(offenders).toEqual([]);
  });
});
