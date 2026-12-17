import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import type { TurnRecord } from '../ui/src/components/chat/lib/turns/types';
import * as transcriptChangesModel from './transcript-changes-model';

const root = path.dirname(fileURLToPath(import.meta.url));
type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };

const source = readFileSync(path.join(root, 'transcript-changes.tsx'), 'utf8');
const transpiled = ts.transpileModule(source, {
  fileName: 'transcript-changes.tsx',
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2023,
    jsx: ts.JsxEmit.React,
    jsxFactory: 'jsx',
    jsxFragmentFactory: 'Fragment',
  },
}).outputText;

function loadChangesCard(options: {
  os?: string;
  desktop?: boolean;
  tokens?: Record<string, string>;
} = {}) {
  const platform = { os: options.os ?? 'macos', desktop: options.desktop ?? true };
  const tokens = options.tokens ?? {
    background: '#fffdf4',
    foreground: '#212121',
    'muted-foreground': '#686663',
  };
  const jsx = (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({
    type,
    props: props ?? {},
    children,
  });
  const exports = {} as typeof import('./transcript-changes');
  vm.runInNewContext(transpiled, {
    exports,
    jsx,
    Fragment: 'Fragment',
    If: 'If',
    require(id: string) {
      if (id === 'nsh' || id === './appearance-colors') {
        const signal = <T,>(value: T) =>
          Object.assign(() => value, {
            set(next: T) {
              value = next;
            },
          });
        return {
          cleanup: () => {},
          computed: <T,>(read: () => T) => () => read(),
          effect: (fn: () => void | (() => void)) => {
            fn();
          },
          platform,
          signal,
          Text: 'Text',
          token: (name: string) => tokens[name] ?? `token:${name}`,
          untracked: <T,>(work: () => T) => work(),
          View: 'View',
        };
      }
      if (id === 'nsh/base') return { Button: 'Button' };
      if (id === './kit') return { createActive: () => () => true };
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './glass-surface') return { androidMotionInFlight: () => false };
      if (id === './file-type-icon') return { NativeFileTypeIcon: 'NativeFileTypeIcon' };
      if (id === './virtual-rows') {
        return {
          NativeVirtualRows: (props: { each: unknown[]; children?: unknown }, ...rest: unknown[]) => {
            const renderRow = (props.children ?? rest[0]) as ((item: () => unknown) => unknown) | undefined;
            return {
              type: 'NativeVirtualRows',
              props,
              children: typeof renderRow === 'function' ? props.each.map(item => renderRow(() => item)) : [],
            };
          },
        };
      }
      if (id === './i18n') return { t: (key: string) => key };
      if (id === './state') return { cachedTurnChanges: () => undefined, loadTurnChanges: vi.fn() };
      if (id === './transcript-changes-model') return transcriptChangesModel;
      throw new Error(`Unexpected import: ${id}`);
    },
  });
  return exports;
}

function collectNodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(collectNodes);
  if (!value || typeof value !== 'object' || !('props' in value)) return [];
  const node = value as Node;
  if (node.type === 'If') {
    if (!node.props.when) return [];
    const whenValue = node.props.when;
    return node.children.flatMap(child =>
      collectNodes(typeof child === 'function' ? child(() => whenValue) : child),
    );
  }
  if (node.type === 'Fragment') return node.children.flatMap(collectNodes);
  if (typeof node.type === 'function') {
    return collectNodes(
      (node.type as (props: Record<string, unknown>, ...children: unknown[]) => unknown)(
        node.props,
        ...node.children,
      ),
    );
  }
  return [node, ...node.children.flatMap(collectNodes)];
}

function makeTurn(): TurnRecord {
  const changedFiles = [
    { file: 'packages/nsh/a.ts', additions: 4, deletions: 1 },
    { file: 'packages/nsh/b.ts', additions: 3, deletions: 1 },
    { file: 'packages/nsh/c.ts', additions: 2, deletions: 1 },
    { file: 'packages/nsh/d.ts', additions: 3, deletions: 0 },
  ];
  return {
    turnId: 'turn-1',
    changedFiles,
    diffStats: {
      files: changedFiles.length,
      additions: 12,
      deletions: 3,
      hasDiffs: true,
    },
  } as unknown as TurnRecord;
}

describe('NativeTurnChangesCard surface palette and contrast', () => {
  it('derives every card surface layer from active theme tokens with clear button contrast and no bg-secondary collision', () => {
    const { NativeTurnChangesCard } = loadChangesCard({
      os: 'macos',
      desktop: true,
      tokens: {
        background: '#fffdf4',
        foreground: '#212121',
        'muted-foreground': '#686663',
      },
    });
    const tree = NativeTurnChangesCard({
      turn: makeTurn(),
      target: { kind: 'session', id: 's1', directory: '/repo' } as never,
      directories: ['/repo'],
      operation: () => ({ current: () => true, request: vi.fn() }) as never,
      onOpen: vi.fn(),
      onRevert: vi.fn(async () => {}),
      revertDisabled: false,
    });
    const all = collectNodes(tree);

    expect(all.some(node => typeof node.props.class === 'string' && node.props.class.includes('bg-secondary'))).toBe(
      false,
    );

    const card = all.find(node => node.props.testID === 'turn-changes-turn-1');
    expect(card?.props.style).toEqual({
      backgroundColor: 'color-mix(in srgb, #212121 5.5%, #fffdf4)',
      borderWidth: 0.5,
      borderColor: 'color-mix(in srgb, #212121 8%, transparent)',
    });

    const iconBadge = all.find(
      node =>
        node.type === 'View' &&
        typeof node.props.style === 'object' &&
        (node.props.style as Record<string, unknown>)?.backgroundColor ===
          'color-mix(in srgb, #212121 9.5%, #fffdf4)',
    );
    expect(iconBadge).toBeDefined();
    const badgeIcon = collectNodes(iconBadge).find(node => node.type === 'Icon');
    expect(badgeIcon?.props.color).toBeUndefined();
    expect(badgeIcon?.props.opacity).toBe(0.85);
    expect(
      all.some(
        node =>
          node.type === 'Icon' &&
          typeof node.props.color === 'string' &&
          node.props.color.includes('color-mix('),
      ),
    ).toBe(false);

    const viewBtn = all.find(node => node.props.testID === 'turn-changes-open');
    expect(viewBtn?.props.style).toEqual({
      backgroundColor: 'color-mix(in srgb, #212121 11%, #fffdf4)',
      borderWidth: 0.5,
      borderColor: 'color-mix(in srgb, #212121 10%, transparent)',
    });
    expect(viewBtn?.props.hoverStyle).toEqual({
      backgroundColor: 'color-mix(in srgb, #212121 16%, #fffdf4)',
    });
    expect(viewBtn?.props.activeStyle).toEqual({
      backgroundColor: 'color-mix(in srgb, #212121 20%, #fffdf4)',
    });

    const undoBtn = all.find(node => node.props.testID === 'turn-changes-undo');
    const undoIcon = collectNodes(undoBtn).find(node => node.type === 'Icon');
    expect(undoIcon?.props.color).toBe('#686663');

    const listSurface = all.find(
      node =>
        node.type === 'View' &&
        typeof node.props.style === 'object' &&
        (node.props.style as Record<string, unknown>)?.backgroundColor ===
          'color-mix(in srgb, #212121 2%, #fffdf4)',
    );
    expect(listSurface).toBeDefined();

    const expandBtn = all.find(node => node.props.testID === 'turn-changes-expand');
    const expandIcon = collectNodes(expandBtn).find(node => node.type === 'Icon');
    expect(expandIcon?.props.color).toBe('#686663');

    const fileBtn = all.find(node => node.props.testID === 'turn-change-file-packages/nsh/a.ts');
    expect(String(fileBtn?.props.class ?? '')).not.toContain('bg-accent');
    expect(fileBtn?.props.hoverStyle).toEqual({
      backgroundColor: 'color-mix(in srgb, #212121 6%, #fffdf4)',
    });
    expect(fileBtn?.props.activeStyle).toEqual({
      backgroundColor: 'color-mix(in srgb, #212121 10%, #fffdf4)',
    });
  });

  it('keeps touch active feedback without desktop hoverStyle on mobile', () => {
    const { NativeTurnChangesCard } = loadChangesCard({
      os: 'ios',
      desktop: false,
      tokens: {
        background: '#fffdf4',
        foreground: '#212121',
        'muted-foreground': '#686663',
      },
    });
    const tree = NativeTurnChangesCard({
      turn: makeTurn(),
      target: { kind: 'session', id: 's1', directory: '/repo' } as never,
      directories: ['/repo'],
      operation: () => ({ current: () => true, request: vi.fn() }) as never,
      onOpen: vi.fn(),
      onRevert: vi.fn(async () => {}),
      revertDisabled: false,
    });
    const all = collectNodes(tree);
    const viewBtn = all.find(node => node.props.testID === 'turn-changes-open');
    expect(viewBtn?.props.hoverStyle).toBeUndefined();
    expect(viewBtn?.props.activeStyle).toEqual({
      backgroundColor: 'color-mix(in srgb, #212121 20%, #fffdf4)',
    });
    const fileBtn = all.find(node => node.props.testID === 'turn-change-file-packages/nsh/a.ts');
    expect(fileBtn?.props.hoverStyle).toBeUndefined();
    expect(fileBtn?.props.activeStyle).toEqual({
      backgroundColor: 'color-mix(in srgb, #212121 10%, #fffdf4)',
    });
  });

  it('bounds collapsed preview, skips eager auto-diff, and caps expanded/sheet rows on mobile for huge turns', () => {
    const { NativeTurnChangesCard } = loadChangesCard({
      os: 'android',
      desktop: false,
      tokens: {
        background: '#141414',
        foreground: '#dedede',
        'muted-foreground': '#999999',
      },
    });
    const hugeFiles = Array.from({ length: 24853 }, (_, i) => `src/file_${i}.ts`);
    const hugeTurn = {
      turnId: 'turn-huge',
      turnDiffFromMessageId: 'msg-u1',
      turnDiffFiles: hugeFiles,
      turnDiffFileCount: 24853,
      turnDiffSignature: 'idle_1|n:24853|h:deadbeef',
      diffStats: { files: 24853, additions: 0, deletions: 0, hasDiffs: true },
    } as unknown as TurnRecord;
    const request = vi.fn();
    const onOpen = vi.fn();
    const disclosure = Object.assign(() => false, { set: vi.fn() });

    const collapsed = NativeTurnChangesCard({
      turn: hugeTurn,
      target: { kind: 'session', id: 's1', directory: '/repo' } as never,
      directories: ['/repo'],
      operation: () => ({ current: () => true, request }) as never,
      onOpen,
      onRevert: vi.fn(async () => {}),
      revertDisabled: false,
      disclosure: disclosure as never,
    });
    const collapsedNodes = collectNodes(collapsed);
    const collapsedVirtual = collapsedNodes.find(n => n.type === 'NativeVirtualRows');
    expect((collapsedVirtual?.props.each as unknown[]).length).toBe(3);
    // Must not auto-fetch a massive 24,853-file diff on mobile mount.
    expect(request).not.toHaveBeenCalled();

    const expandedDisclosure = Object.assign(() => true, { set: vi.fn() });
    const expanded = NativeTurnChangesCard({
      turn: hugeTurn,
      target: { kind: 'session', id: 's1', directory: '/repo' } as never,
      directories: ['/repo'],
      operation: () => ({ current: () => true, request }) as never,
      onOpen,
      onRevert: vi.fn(async () => {}),
      revertDisabled: false,
      disclosure: expandedDisclosure as never,
    });
    const expandedNodes = collectNodes(expanded);
    const expandedVirtual = expandedNodes.find(n => n.type === 'NativeVirtualRows');
    expect((expandedVirtual?.props.each as unknown[]).length).toBe(transcriptChangesModel.MOBILE_TURN_CHANGES_DISPLAY_LIMIT);
    expect(expandedNodes.some(n => n.props.testID === 'turn-changes-mobile-capped')).toBe(true);
  });
});
