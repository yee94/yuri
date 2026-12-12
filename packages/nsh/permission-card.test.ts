import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import * as permissionModel from './permission-model';
import type { Row } from './model';

type Element = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function createFixture(options: { desktop?: boolean; os?: 'ios' | 'android' | 'macos' } = {}) {
  const cleanups: Array<() => void> = [];
  const signal = <T>(initial: T) => {
    let value = initial;
    return Object.assign(() => value, { set: (next: T) => { value = next; } });
  };
  const h = (type: unknown, props: Element['props'] | null, ...children: unknown[]): Element => ({
    type,
    props: props ?? {},
    children,
  });
  const plat = {
    os: options.os ?? (options.desktop ? 'macos' : 'ios'),
    desktop: options.desktop === true,
  };
  const haptics = vi.fn();

  const imports: Record<string, unknown> = {
    nsh: {
      cleanup: (work: () => void) => cleanups.push(work),
      colorScheme: () => 'light',
      computed: <T>(read: () => T) => read,
      effect: (work: () => void) => { work(); },
      platform: plat,
      Scroll: 'Scroll',
      signal,
      Text: 'Text',
      token: (name: string) => name,
      untracked: <T>(work: () => T) => work(),
      View: 'View',
    },
    'nsh/base': { Button: 'Button', Input: 'Input' },
    './appearance': {
      nativeAppearance: { current: () => null },
      nativeAgentPaletteTokens: () => ({ '--status-warning': '#d97706' }),
    },
    './chat-haptics': { chatPressFeedback: haptics },
    './file-type-icon': { NativeFileTypeIcon: 'NativeFileTypeIcon' },
    './glass-surface': {
      androidFlatSurface: (fill?: string) => (plat.os === 'android' ? { backgroundColor: fill ?? 'card', borderWidth: 0.5 } : {}),
    },
    './Icon': { Icon: 'Icon' },
    './i18n': { t: (key: string) => key },
    './kit': {
      createActive: () => () => true,
      createStore: <T extends Record<string, unknown>>(initial: T) => {
        const getters = {} as Record<string, () => unknown>;
        const state = { ...initial };
        for (const key of Object.keys(state)) getters[key] = () => state[key];
        const set = (keyOrPatch: string | Partial<T>, value?: unknown) => {
          if (typeof keyOrPatch === 'string') (state as Record<string, unknown>)[keyOrPatch] = value;
          else Object.assign(state, keyOrPatch);
        };
        return [getters, set] as const;
      },
    },
    './native-glass-controls': { GlassButton: 'GlassButton' },
    './permission-model': permissionModel,
  };

  const dir = path.dirname(fileURLToPath(import.meta.url));
  const loadTsx = (filename: string) => {
    const fullPath = path.join(dir, filename);
    const code = ts.transpileModule(readFileSync(fullPath, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'h' },
    }).outputText;
    const modExports: Record<string, unknown> = {};
    vm.runInNewContext(
      code,
      {
        exports: modExports,
        require: (name: string) => {
          if (name === './appearance-colors') return imports.nsh; if (!(name in imports)) throw new Error(`Unbound ${filename} import: ${name}`);
          return imports[name];
        },
        h,
        If: 'If',
        Each: 'Each',
      },
      { filename: fullPath },
    );
    return modExports;
  };

  imports['./blocking-card'] = loadTsx('blocking-card.tsx');
  const exports = loadTsx('permission-card.tsx') as {
    PermissionCard?: (props: { item: () => Row; scope: unknown }) => Element;
  };

  const expand = (value: unknown): Element[] => {
    if (Array.isArray(value)) return value.flatMap(expand);
    if (!value || typeof value !== 'object' || !('type' in value)) return [];
    const node = value as Element;
    if (typeof node.type === 'function') {
      const mergedProps = node.children.length > 0 ? { ...node.props, children: node.children } : node.props;
      return expand((node.type as (props: Record<string, unknown>) => unknown)(mergedProps));
    }
    if (node.type === 'If') {
      if (!node.props.when) return expand(node.props.else);
      const first = node.children[0];
      if (typeof first === 'function') return expand((first as (val: () => unknown) => unknown)(() => node.props.when));
      return expand(node.children);
    }
    if (node.type === 'Each') {
      const items = Array.isArray(node.props.of) ? node.props.of : [];
      const render = node.children[0] as ((item: () => unknown, index: () => number) => unknown) | undefined;
      if (typeof render !== 'function') return [];
      return items.flatMap((entry, index) => expand(render(() => entry, () => index)));
    }
    return [node, ...node.children.flatMap(expand)];
  };

  const find = (root: Element, testID: string) => expand(root).find(node => node.props.testID === testID);
  const textOf = (node: Element | undefined): string => {
    if (!node) return '';
    return expand(node)
      .flatMap(el => el.children.filter(child => typeof child === 'string' || typeof child === 'number').map(String))
      .join('');
  };

  return {
    PermissionCard: exports.PermissionCard!,
    expand,
    find,
    textOf,
    haptics,
    dispose: () => cleanups.splice(0).reverse().forEach(fn => fn()),
  };
}

describe('PermissionCard (QuestionCard-aligned visual & interaction contract)', () => {
  it('uses QuestionCard two-layer tray radii and surfaces across iOS, Android, and Desktop', () => {
    const row: Row = {
      id: 'perm_style',
      sessionID: 'ses_style',
      action: 'bash',
      resources: ['ls -la'],
      metadata: { command: 'ls -la', description: 'List files' },
    };
    const scope = {
      chat: { replyPermission: vi.fn(async () => undefined) },
      disabled: () => false,
      perform: async (work: () => Promise<void>) => { await work(); },
    };

    for (const [label, opts, expectedRadius, expectedTrayBg] of [
      ['ios', { os: 'ios' as const }, 22, 'color-mix(in srgb, foreground 5.5%, background)'],
      ['android', { os: 'android' as const }, 22, 'card'],
      ['desktop', { desktop: true, os: 'macos' as const }, 14, 'color-mix(in srgb, foreground 5.5%, background)'],
    ] as const) {
      const f = createFixture(opts);
      const tree = f.PermissionCard({ item: () => row, scope });
      const card = f.find(tree, 'permission-card-perm_style');
      expect(card, label).toBeDefined();
      const tray = card!.children[0] as Element;
      expect(tray.props.style).toMatchObject({ borderRadius: expectedRadius, backgroundColor: expectedTrayBg });
      expect(f.textOf(f.find(tree, 'permission-caption'))).toBe('sessions.sidebar.session.status.permissionRequired');
      expect(f.textOf(f.find(tree, 'permission-tool-badge'))).toBe('bash');
      expect(f.textOf(f.find(tree, 'permission-summary'))).toBe('List files');
      expect(f.find(tree, 'permission-code-block')).toBeDefined();
      expect(f.find(tree, 'permission-patterns')).toBeUndefined();

      const rejectBtn = f.find(tree, 'permission-reject')!;
      const alwaysBtn = f.find(tree, 'permission-always')!;
      const onceBtn = f.find(tree, 'permission-once')!;
      expect(rejectBtn.type).toBe('GlassButton');
      expect(alwaysBtn.type).toBe('GlassButton');
      expect(onceBtn.type).toBe('GlassButton');
      expect(onceBtn.props.prominent).toBe(true);
      expect(onceBtn.props.icon).toBe('check');
      expect(onceBtn.props.symbol).toBe('checkmark');
      f.dispose();
    }
  });

  it('expands optional inline note row, tracks keyboard focus, persists draft across remount, and submits note with decision', async () => {
    const row: Row = {
      id: 'perm_note',
      sessionID: 'ses_note',
      action: 'edit',
      resources: ['packages/nsh/app.tsx'],
      save: ['packages/nsh/*'],
      metadata: {
        filePath: 'packages/nsh/app.tsx',
        diff: '@@ -1 +1 @@\n-a\n+b',
        replaceAll: true,
      },
      source: { messageID: 'msg_internal', id: 'call_internal' },
    };
    const replyPermission = vi.fn(async () => undefined);
    const focusChanges: boolean[] = [];
    const scope = {
      chat: { replyPermission },
      disabled: () => false,
      perform: async (work: () => Promise<void>, onFailure: (msg: string) => void) => {
        try { await work(); } catch (error) { onFailure(error instanceof Error ? error.message : 'failed'); }
      },
      onAnswerFocusChange: (focused: boolean) => focusChanges.push(focused),
    };

    const f = createFixture({ os: 'ios' });
    const render = () => f.PermissionCard({ item: () => row, scope });

    let tree = render();
    expect(f.find(tree, 'permission-replace-all')).toBeDefined();
    expect(f.find(tree, 'permission-always-rules')).toBeDefined();
    expect(f.textOf(f.find(tree, 'permission-card-perm_note'))).not.toContain('msg_internal');
    expect(f.find(tree, 'permission-note-toggle')).toBeDefined();
    expect(f.find(tree, 'permission-note-input')).toBeUndefined();

    // Open inline note input
    (f.find(tree, 'permission-note-toggle')!.props.onPress as () => void)();
    tree = render();
    const input = f.find(tree, 'permission-note-input')!;
    expect(input).toBeDefined();
    (input.props.onFocus as () => void)();
    expect(focusChanges).toEqual([true]);

    // Blurring while empty collapses back to the quiet row
    (input.props.onBlur as () => void)();
    expect(focusChanges).toEqual([true, false]);
    tree = render();
    expect(f.find(tree, 'permission-note-toggle')).toBeDefined();

    // Re-open, type a note, blur keeps the draft open and survives remount
    (f.find(tree, 'permission-note-toggle')!.props.onPress as () => void)();
    tree = render();
    (f.find(tree, 'permission-note-input')!.props.onChange as (e: { value: string }) => void)({ value: '  Only this file  ' });
    (f.find(tree, 'permission-note-input')!.props.onBlur as () => void)();
    tree = render();
    expect(f.find(tree, 'permission-note-input')!.props.value).toBe('  Only this file  ');

    // Submit "once" forwards trimmed note and discards draft
    (f.find(tree, 'permission-once')!.props.onPress as () => void)();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(replyPermission).toHaveBeenCalledWith('perm_note', 'once', 'Only this file');
    expect(f.haptics).toHaveBeenCalled();

    tree = render();
    expect(f.find(tree, 'permission-note-toggle')).toBeDefined();
    f.dispose();
  });

  it('surfaces errors on failure and clears draft silently when request is already 404', async () => {
    const row: Row = {
      id: 'perm_err',
      sessionID: 'ses_err',
      action: 'external_directory',
      resources: ['/tmp/outside/*'],
      metadata: { filepath: '/tmp/outside' },
    };

    const replyPermission = vi.fn()
      .mockRejectedValueOnce(new Error('Host offline'))
      .mockRejectedValueOnce(Object.assign(new Error('Permission request not found'), { status: 404 }));

    const failures: string[] = [];
    const scope = {
      chat: { replyPermission },
      disabled: () => false,
      perform: async (work: () => Promise<void>, onFailure: (msg: string) => void) => {
        try { await work(); } catch (error) {
          const message = error && typeof (error as { message?: unknown }).message === 'string'
            ? (error as { message: string }).message
            : 'failed';
          failures.push(message);
          onFailure(message);
        }
      },
    };

    const f = createFixture({ desktop: true });
    let tree = f.PermissionCard({ item: () => row, scope });
    (f.find(tree, 'permission-note-toggle')!.props.onPress as () => void)();
    tree = f.PermissionCard({ item: () => row, scope });
    (f.find(tree, 'permission-note-input')!.props.onChange as (e: { value: string }) => void)({ value: 'do not allow' });

    // First attempt fails -> reports failure and preserves draft
    (f.find(tree, 'permission-reject')!.props.onPress as () => void)();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(failures).toEqual(['Host offline']);
    const afterFail = f.PermissionCard({ item: () => row, scope });
    expect(replyPermission).toHaveBeenNthCalledWith(1, 'perm_err', 'reject', 'do not allow');
    expect(f.find(afterFail, 'permission-note-input')!.props.value).toBe('do not allow');

    // Second attempt receives 404 -> silently discards draft without reporting another failure
    (f.find(afterFail, 'permission-always')!.props.onPress as () => void)();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(failures).toEqual(['Host offline']);
    const afterStale = f.PermissionCard({ item: () => row, scope });
    expect(replyPermission).toHaveBeenNthCalledWith(2, 'perm_err', 'always', 'do not allow');
    expect(f.find(afterStale, 'permission-note-toggle')).toBeDefined();
    f.dispose();
  });

  it('renders webfetch request line and metadata rows cleanly', () => {
    const row: Row = {
      id: 'perm_fetch',
      sessionID: 'ses_fetch',
      action: 'webfetch',
      resources: ['https://example.com/api'],
      metadata: {
        url: 'https://example.com/api',
        method: 'POST',
        headers: { Authorization: 'redacted' },
        timeout: 8000,
      },
    };
    const scope = {
      chat: { replyPermission: vi.fn(async () => undefined) },
      disabled: () => false,
      perform: async (work: () => Promise<void>) => { await work(); },
    };
    const f = createFixture({ os: 'ios' });
    const tree = f.PermissionCard({ item: () => row, scope });
    expect(f.textOf(f.find(tree, 'permission-tool-badge'))).toBe('webfetch');
    expect(f.textOf(f.find(tree, 'permission-request-line'))).toContain('POST');
    expect(f.textOf(f.find(tree, 'permission-request-line'))).toContain('https://example.com/api');
    expect(f.find(tree, 'permission-patterns')).toBeUndefined();
    expect(f.textOf(f.find(tree, 'permission-meta'))).toContain('8000ms');
    f.dispose();
  });
});
