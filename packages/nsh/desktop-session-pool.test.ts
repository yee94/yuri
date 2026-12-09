import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { createTestNshRuntime } from './kit/test-signals';
import type { ChatTarget } from './model';
import {
  DESKTOP_RETAINED_CHAT_MAX_ENTRIES,
  EMPTY_DESKTOP_RETAINED_CHAT_POOL,
  desktopChatMountKey,
  desktopChatSessionKey,
  reconcileDesktopRetainedChats,
  type DesktopRetainedChatEntry,
} from './desktop-session-pool';

function makeEntry(id: string, rev = 0, dir = '/repo'): DesktopRetainedChatEntry {
  const target: ChatTarget = { kind: 'session', id, directory: dir };
  return {
    mountKey: desktopChatMountKey(target, rev),
    sessionKey: desktopChatSessionKey(target),
    target,
  };
}

describe('reconcileDesktopRetainedChats', () => {
  it('keeps rendered order and array reference identical on warm cache hits (zero native view reordering)', () => {
    const a = makeEntry('s-a');
    const b = makeEntry('s-b');
    const c = makeEntry('s-c');

    let pool = reconcileDesktopRetainedChats(EMPTY_DESKTOP_RETAINED_CHAT_POOL, a);
    pool = reconcileDesktopRetainedChats(pool, b);
    pool = reconcileDesktopRetainedChats(pool, c);
    const renderedRefBeforeHit = pool.rendered;

    expect(pool.rendered.map(entry => entry.mountKey)).toEqual([a.mountKey, b.mountKey, c.mountKey]);
    expect(pool.lruKeys).toEqual([a.mountKey, b.mountKey, c.mountKey]);

    // Switching back to A is a warm hit: LRU updates, but `rendered` keeps exact reference & order.
    const hitA = reconcileDesktopRetainedChats(pool, a);
    expect(hitA.rendered).toBe(renderedRefBeforeHit);
    expect(hitA.lruKeys).toEqual([b.mountKey, c.mountKey, a.mountKey]);

    // Re-selecting the already most-recent entry returns the exact same pool reference (no reactive churn).
    expect(reconcileDesktopRetainedChats(hitA, a)).toBe(hitA);
  });

  it('evicts the least-recently-used inactive entry once the pool exceeds maxEntries', () => {
    expect(DESKTOP_RETAINED_CHAT_MAX_ENTRIES).toBe(3);
    const a = makeEntry('s-a');
    const b = makeEntry('s-b');
    const c = makeEntry('s-c');
    const d = makeEntry('s-d');

    let pool = reconcileDesktopRetainedChats(EMPTY_DESKTOP_RETAINED_CHAT_POOL, a);
    pool = reconcileDesktopRetainedChats(pool, b);
    pool = reconcileDesktopRetainedChats(pool, c);
    // Touch A so B becomes least-recently used.
    pool = reconcileDesktopRetainedChats(pool, a);
    // Opening D evicts B, keeping A, C, D.
    pool = reconcileDesktopRetainedChats(pool, d);

    expect(pool.rendered.map(entry => entry.target.id)).toEqual(['s-a', 's-c', 's-d']);
    expect(pool.lruKeys).toEqual([c.mountKey, a.mountKey, d.mountKey]);
  });

  it('replaces an older syncRevision for the same logical session in place without consuming a second slot', () => {
    const a0 = makeEntry('s-a', 0);
    const b0 = makeEntry('s-b', 0);
    const c0 = makeEntry('s-c', 0);
    const a1 = makeEntry('s-a', 1);

    let pool = reconcileDesktopRetainedChats(EMPTY_DESKTOP_RETAINED_CHAT_POOL, a0);
    pool = reconcileDesktopRetainedChats(pool, b0);
    pool = reconcileDesktopRetainedChats(pool, c0);
    pool = reconcileDesktopRetainedChats(pool, a1);

    expect(pool.rendered.map(entry => entry.mountKey)).toEqual([a1.mountKey, b0.mountKey, c0.mountKey]);
    expect(pool.lruKeys).toEqual([b0.mountKey, c0.mountKey, a1.mountKey]);
  });

  it('replaces a prior directory entry in place when a session moves to a new worktree', () => {
    const oldEntry = makeEntry('s-a', 0, '/repo/main');
    const other = makeEntry('s-b', 0, '/repo/main');
    const movedEntry = makeEntry('s-a', 0, '/worktrees/feat');

    let pool = reconcileDesktopRetainedChats(EMPTY_DESKTOP_RETAINED_CHAT_POOL, oldEntry);
    pool = reconcileDesktopRetainedChats(pool, other);
    pool = reconcileDesktopRetainedChats(pool, movedEntry);

    expect(pool.rendered.map(entry => entry.mountKey)).toEqual([other.mountKey, movedEntry.mountKey].sort());
    expect(pool.rendered.some(entry => entry.target.directory === '/repo/main' && entry.target.id === 's-a')).toBe(false);
    expect(pool.lruKeys).toEqual([other.mountKey, movedEntry.mountKey]);
  });

  it('preserves warm entries when switching to draft (null active entry)', () => {
    const a = makeEntry('s-a');
    const b = makeEntry('s-b');

    let pool = reconcileDesktopRetainedChats(EMPTY_DESKTOP_RETAINED_CHAT_POOL, a);
    pool = reconcileDesktopRetainedChats(pool, b);
    const onDraft = reconcileDesktopRetainedChats(pool, null);

    expect(onDraft).toBe(pool);
    expect(onDraft.rendered.map(entry => entry.target.id)).toEqual(['s-a', 's-b']);
  });
});

function findAstNodes<T extends ts.Node>(source: ts.SourceFile, match: (node: ts.Node) => node is T): T[] {
  const found: T[] = [];
  const visit = (node: ts.Node) => {
    if (match(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function evalProductionSnippet<T>(code: string, ports: Record<string, unknown>): T {
  const output = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2023 } }).outputText;
  return new Function(...Object.keys(ports), output)(...Object.values(ports)) as T;
}

describe('DesktopChat warm-pool forkStage cleanup', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const source = ts.createSourceFile(
    'desktop-chat.tsx',
    readFileSync(path.join(root, 'desktop-chat.tsx'), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );

  it('clears forkStage after onOpenChat hands off to the forked session and when a warm view deactivates', () => {
    const rt = createTestNshRuntime();
    const forkStage = rt.signal<'preparing' | 'copying' | 'opening' | null>(null);
    const viewActive = rt.signal(true);
    const opened: ChatTarget[] = [];
    const ui = { forkStage };
    const setUi = (key: string, value: 'preparing' | 'copying' | 'opening' | null) => {
      if (key === 'forkStage') forkStage.set(value);
    };

    const historyCall = findAstNodes(source, ts.isCallExpression).find(
      node => node.expression.getText(source) === 'createNativeTranscriptHistory',
    );
    expect(historyCall).toBeDefined();
    const historyArg = historyCall!.arguments[0] as ts.ObjectLiteralExpression;
    const onOpenChatProp = historyArg.properties.find(
      prop => ts.isPropertyAssignment(prop) && prop.name.getText(source) === 'onOpenChat',
    ) as ts.PropertyAssignment | undefined;
    const onForkStageProp = historyArg.properties.find(
      prop => ts.isPropertyAssignment(prop) && prop.name.getText(source) === 'onForkStage',
    ) as ts.PropertyAssignment | undefined;
    expect(onOpenChatProp).toBeDefined();
    expect(onForkStageProp).toBeDefined();

    const forkClearEffect = findAstNodes(source, ts.isCallExpression).find(
      node =>
        node.expression.getText(source) === 'effect' &&
        node.arguments[0]?.getText(source).includes("ui.forkStage() === 'opening'") &&
        node.arguments[0]?.getText(source).includes('!viewActive()'),
    );
    expect(forkClearEffect).toBeDefined();

    const desktopOpenSession = vi.fn((target: ChatTarget) => {
      opened.push(target);
      // Warm-retained source DesktopChat stays mounted with viewActive = false.
      viewActive.set(false);
    });

    const onForkStage = evalProductionSnippet<(stage: 'preparing' | 'copying' | 'opening' | null) => void>(
      `return (${onForkStageProp!.initializer.getText(source)});`,
      { setUi },
    );
    const onOpenChat = evalProductionSnippet<(target: ChatTarget) => void>(
      `return (${onOpenChatProp!.initializer.getText(source)});`,
      {
        current: () => true,
        chat: { active: () => true },
        desktopOpenSession,
        scopedChatTarget: (t: ChatTarget) => t,
        setUi,
      },
    );
    evalProductionSnippet<void>(`${forkClearEffect!.getText(source)};`, {
      effect: rt.effect,
      ui,
      viewActive,
      setUi,
    });

    // Main-pane warm-pool fork: old view hides, forkStage clears so revisiting never sticks on "3 / 3".
    onForkStage('preparing');
    onForkStage('copying');
    onForkStage('opening');
    expect(forkStage()).toBe('opening');
    onOpenChat({ kind: 'session', id: 's-forked', directory: '/repo', title: 'Forked' });
    expect(opened.map(item => item.id)).toEqual(['s-forked']);
    expect(forkStage()).toBeNull();

    // Returning to the warm-retained old session stays clean.
    viewActive.set(true);
    expect(forkStage()).toBeNull();

    // Context-panel / MiniChat fork where source view stays visible (viewActive remains true):
    desktopOpenSession.mockImplementationOnce((target: ChatTarget) => {
      opened.push(target);
    });
    onForkStage('opening');
    onOpenChat({ kind: 'session', id: 's-forked-2', directory: '/repo', title: 'Forked 2' });
    expect(viewActive()).toBe(true);
    expect(forkStage()).toBeNull();

    // Safety net: deactivating a view while stuck in 'opening' also clears it without touching 'copying'.
    onForkStage('copying');
    viewActive.set(false);
    expect(forkStage()).toBe('copying');
    viewActive.set(true);
    onForkStage('opening');
    viewActive.set(false);
    expect(forkStage()).toBeNull();
  });
});
