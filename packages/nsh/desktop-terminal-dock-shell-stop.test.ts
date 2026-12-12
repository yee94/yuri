import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as radashi from 'radashi';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import * as desktopShellLog from './desktop-shell-log';
import { createTestNshRuntime } from './kit/test-signals';
import * as model from './model';

const root = path.dirname(fileURLToPath(import.meta.url));

type LazyNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: Array<() => unknown>;
};

type SnapshotNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
};

const lazyJsxTransformer: ts.TransformerFactory<ts.SourceFile> = context => file => {
  const visit = (node: ts.Node): ts.Node => {
    const next = ts.visitEachChild(node, visit, context);
    if (!ts.isCallExpression(next) || !ts.isIdentifier(next.expression) || next.expression.text !== 'jsx') {
      return next;
    }
    const [type, props, ...children] = next.arguments;
    const getters =
      props && ts.isObjectLiteralExpression(props)
        ? ts.factory.updateObjectLiteralExpression(
            props,
            props.properties.map(property =>
              ts.isPropertyAssignment(property)
                ? ts.factory.createGetAccessorDeclaration(
                    undefined,
                    property.name,
                    [],
                    undefined,
                    ts.factory.createBlock([ts.factory.createReturnStatement(property.initializer)]),
                  )
                : property,
            ),
          )
        : props;
    return ts.factory.updateCallExpression(next, next.expression, next.typeArguments, [
      type,
      getters,
      ...children.map(child =>
        ts.factory.createArrowFunction(
          undefined,
          undefined,
          [],
          undefined,
          ts.factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
          child,
        ),
      ),
    ]);
  };
  return ts.visitNode(file, visit) as ts.SourceFile;
};

const compiledDock = ts.transpileModule(readFileSync(path.join(root, 'desktop-terminal-dock.tsx'), 'utf8'), {
  fileName: 'desktop-terminal-dock.tsx',
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2023,
    jsx: ts.JsxEmit.React,
    jsxFactory: 'jsx',
    jsxFragmentFactory: 'Fragment',
  },
  transformers: { after: [lazyJsxTransformer] },
}).outputText;

function evalNode(value: unknown, out: SnapshotNode[] = []): SnapshotNode[] {
  if (value === null || value === undefined || value === false || value === true) return out;
  if (Array.isArray(value)) {
    for (const item of value) evalNode(item, out);
    return out;
  }
  if (typeof value === 'function') {
    return evalNode((value as () => unknown)(), out);
  }
  if (typeof value !== 'object') return out;
  const node = value as LazyNode;
  if (node.type === 'If') {
    if (Boolean(node.props?.when)) {
      for (const c of node.children) evalNode(c(), out);
    } else if (node.props?.else !== undefined) {
      evalNode(node.props.else, out);
    }
    return out;
  }
  if (node.type === 'Each') {
    const items = Array.isArray(node.props?.of) ? node.props.of : [];
    const renderThunk = node.children[0];
    const render = typeof renderThunk === 'function' ? renderThunk() : undefined;
    if (typeof render === 'function') {
      items.forEach((item, index) => {
        evalNode((render as (a: () => unknown, i: () => number) => unknown)(() => item, () => index), out);
      });
    }
    return out;
  }
  if (typeof node.type === 'function') {
    const resolved = (node.type as (p: Record<string, unknown>) => unknown)({
      ...node.props,
      children: node.children,
    });
    return evalNode(resolved, out);
  }
  const snapProps: Record<string, unknown> = {};
  for (const key of Object.keys(node.props ?? {})) {
    if (key === 'trigger') continue;
    snapProps[key] = node.props[key];
  }
  const snapChildren: unknown[] = [];
  for (const c of node.children ?? []) {
    const v = typeof c === 'function' ? c() : c;
    if (typeof v === 'string' || typeof v === 'number') {
      snapChildren.push(String(v));
    } else {
      evalNode(v, out);
    }
  }
  out.push({ type: node.type, props: snapProps, children: snapChildren });
  if (node.props?.trigger !== undefined) {
    evalNode(node.props.trigger, out);
  }
  return out;
}

function nodeText(tree: LazyNode, testID: string): string {
  const collected: SnapshotNode[] = [];
  const walk = (value: unknown, inside: boolean): string[] => {
    const texts: string[] = [];
    if (value === null || value === undefined || typeof value === 'boolean') return texts;
    if (typeof value === 'string' || typeof value === 'number') {
      if (inside) texts.push(String(value));
      return texts;
    }
    if (Array.isArray(value)) {
      for (const item of value) texts.push(...walk(item, inside));
      return texts;
    }
    if (typeof value === 'function') return walk((value as () => unknown)(), inside);
    if (typeof value !== 'object') return texts;
    const node = value as LazyNode;
    if (node.type === 'If') {
      if (Boolean(node.props?.when)) {
        for (const c of node.children) texts.push(...walk(c(), inside));
      } else if (node.props?.else !== undefined) {
        texts.push(...walk(node.props.else, inside));
      }
      return texts;
    }
    if (node.type === 'Each') {
      const items = Array.isArray(node.props?.of) ? node.props.of : [];
      const render = typeof node.children[0] === 'function' ? node.children[0]() : undefined;
      if (typeof render === 'function') {
        items.forEach((item, index) => {
          texts.push(...walk((render as (a: () => unknown, i: () => number) => unknown)(() => item, () => index), inside));
        });
      }
      return texts;
    }
    if (typeof node.type === 'function') {
      return walk((node.type as (p: Record<string, unknown>) => unknown)({ ...node.props, children: node.children }), inside);
    }
    const matched = inside || node.props?.testID === testID;
    if (node.props?.trigger !== undefined) texts.push(...walk(node.props.trigger, matched));
    for (const c of node.children ?? []) texts.push(...walk(c(), matched));
    return texts;
  };
  void collected;
  return walk(tree, false).join(' ');
}

const settle = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms));

describe('DesktopTerminalDock background shell stop lifecycle', () => {
  function mountDock(options: {
    shells: Array<{ id: string; command: string; output?: string; failDelete?: boolean; deferDelete?: boolean }>;
  }) {
    const rt = createTestNshRuntime();
    const { signal, computed, effect, untracked, batch } = rt;
    const cleanups: Array<() => void> = [];
    const runtimeSubscribers = new Set<(event: model.RuntimeEvent) => void>();
    const toasts: Array<{ title: string; kind: string }> = [];
    let openShellLog: ((req: { id: string; directory: string; command?: string }) => void) | null = null;

    const activeShells = new Map(
      options.shells.map(s => [
        s.id,
        {
          id: s.id,
          command: s.command,
          cwd: '/repo',
          status: 'running',
          output: s.output ?? 'running output\n',
          startedAt: 1_000,
          failDelete: s.failDelete ?? false,
          deferDelete: s.deferDelete ?? false,
        },
      ]),
    );
    const deleteResolvers = new Map<string, () => void>();
    const getInfoAfterDelete: string[] = [];

    const sessionWorkSig = signal({
      authoritative: true,
      executing: new Set<string>(),
      running: new Set<string>(),
      executionStartedAt: new Map<string, number>(),
      runStartedAt: new Map<string, number>(),
      identities: new Map(),
      shells: options.shells.map(s => ({
        id: s.id,
        sessionID: 'ses-1',
        directory: '/repo',
        command: s.command,
        startedAt: 1_000,
      })),
    });

    const bottomTerminalOpen = signal(true);
    const bottomTerminalExpanded = signal(false);
    const activeMainTab = signal<'chat' | 'files'>('chat');
    const activeChat = signal<{ kind: 'session'; id: string; directory: string } | null>({
      kind: 'session',
      id: 'ses-1',
      directory: '/repo',
    });
    const draftDirectory = signal('/repo');

    const jsx = (type: unknown, props: Record<string, unknown> | null, ...children: Array<() => unknown>): LazyNode => ({
      type,
      props: props ?? {},
      children,
    });

    const dockExports: Record<string, unknown> = {};
    const requireFn = (id: string) => {
      if (id === 'nsh') {
        return {
          batch,
          Clipboard: { writeText: async () => {} },
          cleanup: (fn: () => void) => cleanups.push(fn),
          computed,
          effect,
          host: {
            available: () => true,
            on: () => () => {},
            call: async (name: string, params: Record<string, unknown>) => {
              if (name === 'terminal.create') return { sessionId: 'pty-1' };
              if (name !== 'runtime.request') return {};
              const reqPath = String(params.path ?? '');
              const method = String(params.method ?? 'GET').toUpperCase();
              if (reqPath.startsWith('/api/shell?')) {
                return {
                  status: 200,
                  body: {
                    data: [...activeShells.values()].map(s => ({
                      id: s.id,
                      status: s.status,
                      command: s.command,
                      cwd: s.cwd,
                      time: { started: s.startedAt },
                    })),
                  },
                };
              }
              const match = reqPath.match(/^\/api\/shell\/([^/?]+)(\/output)?/);
              if (!match) return { status: 404, body: { error: 'Not found' } };
              const shellId = decodeURIComponent(match[1]!);
              const isOutput = Boolean(match[2]);
              const entry = activeShells.get(shellId);
              if (method === 'DELETE') {
                if (!entry) return { status: 404, body: { error: 'Not found' } };
                if (entry.deferDelete) {
                  await new Promise<void>(resolve => {
                    deleteResolvers.set(shellId, resolve);
                  });
                }
                if (entry.failDelete) {
                  return { status: 500, body: { error: 'Failed to stop' } };
                }
                // Match real OpenCode 2 Shell.remove: delete immediately and return 204 No Content.
                activeShells.delete(shellId);
                return { status: 204, body: null };
              }
              if (!entry) {
                getInfoAfterDelete.push(shellId);
                return { status: 404, body: { error: 'Shell.NotFoundError' } };
              }
              if (isOutput) {
                const cursorMatch = reqPath.match(/cursor=(\d+)/);
                const cursor = cursorMatch ? Number(cursorMatch[1]) : 0;
                const chunk = entry.output.slice(cursor);
                return {
                  status: 200,
                  body: {
                    data: {
                      output: chunk,
                      cursor: entry.output.length,
                      size: entry.output.length,
                      truncated: false,
                    },
                  },
                };
              }
              return {
                status: 200,
                body: {
                  data: {
                    id: entry.id,
                    status: entry.status,
                    command: entry.command,
                    cwd: entry.cwd,
                    time: { started: entry.startedAt },
                  },
                },
              };
            },
          },
          Scroll: 'Scroll',
          signal,
          Text: 'Text',
          untracked,
          View: 'View',
        };
      }
      if (id === 'nsh/base') return { Button: 'Button', Popover: 'Popover', Terminal: 'Terminal' };
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './i18n') return { t: (k: string) => k };
      if (id === './kit') {
        return {
          createActive: () => () => true,
          createDebouncedCallback: (fn: () => void) => ({ run: fn, cancel: () => {} }),
          createInterval: () => {},
          createKeySet: <T,>() => {
            const box = signal(new Set<T>());
            return {
              add: (v: T) => {
                const next = new Set(untracked(box));
                next.add(v);
                box.set(next);
              },
              delete: (v: T) => {
                const next = new Set(untracked(box));
                next.delete(v);
                box.set(next);
              },
              has: (v: T) => box().has(v),
              clear: () => box.set(new Set<T>()),
            };
          },
          createStore: <T extends Record<string, unknown>>(initial: T) => {
            const sigs: Record<string, ReturnType<typeof signal>> = {};
            for (const [k, v] of Object.entries(initial)) sigs[k] = signal(v);
            const setStore = ((keyOrPartial: string | Record<string, unknown> | ((prev: T) => Partial<T>), val?: unknown) => {
              if (typeof keyOrPartial === 'function') {
                const prev = Object.fromEntries(Object.entries(sigs).map(([k, s]) => [k, untracked(s)])) as T;
                for (const [k, v] of Object.entries(keyOrPartial(prev))) sigs[k]?.set(v);
              } else if (typeof keyOrPartial === 'string') {
                const s = sigs[keyOrPartial];
                if (s) s.set(typeof val === 'function' ? (val as (p: unknown) => unknown)(untracked(s)) : val);
              } else {
                for (const [k, v] of Object.entries(keyOrPartial)) sigs[k]?.set(v);
              }
            }) as { (k: unknown, v?: unknown): void; reset: () => void };
            setStore.reset = () => {
              for (const [k, v] of Object.entries(initial)) sigs[k]?.set(v);
            };
            return [sigs, setStore];
          },
          createTimeout: () => {
            let handle: ReturnType<typeof setTimeout> | null = null;
            return {
              schedule: (fn: () => void, ms: number) => {
                if (handle) clearTimeout(handle);
                handle = setTimeout(() => {
                  handle = null;
                  fn();
                }, ms);
              },
              clear: () => {
                if (handle) {
                  clearTimeout(handle);
                  handle = null;
                }
              },
            };
          },
        };
      }
      if (id === './model') return model;
      if (id === './state') {
        return {
          app: {
            projects: () => [],
            connection: () => ({ id: 'local', authorizationID: '' }),
            runtimeScope: () => 'local',
          },
          sessionWork: sessionWorkSig,
          subscribeRuntimeEvents: (fn: (event: model.RuntimeEvent) => void) => {
            runtimeSubscribers.add(fn);
            return () => runtimeSubscribers.delete(fn);
          },
        };
      }
      if (id === './appearance') return { nativeAppearance: { current: () => ({ terminalFontSize: 12 }) } };
      if (id === './desktop-motion') {
        return {
          DESKTOP_BTN_TRANSITION: {},
          DESKTOP_CLOSE_ACTIVE_STYLE: {},
          DESKTOP_ICON_SPRING_ACTIVE_STYLE: {},
          DESKTOP_SOLID_ACTIVE_STYLE: {},
          DesktopSpinner: 'DesktopSpinner',
          desktopCloseButtonHoverStyle: () => ({}),
          desktopIconSpringHoverStyle: () => ({}),
          desktopSpringTransition: () => ({}),
        };
      }
      if (id === './desktop-state') {
        const actions = {
          desktopCurrentDirectory: () => '/repo',
          desktopShowToast: (title: string, kind = 'info') => toasts.push({ title, kind }),
          desktopState: {
            bottomTerminalOpen,
            bottomTerminalExpanded,
            activeMainTab,
            activeChat,
            draftDirectory,
          },
          desktopTerminalScopeKey: () => 'session:ses-1',
          desktopToggleBottomTerminal: () => bottomTerminalOpen.set(!bottomTerminalOpen()),
          hasPendingDesktopShellLogRequest: () => false,
          schedulePersistDesktopLayout: () => {},
          subscribeDesktopShellLogRequests: (_winId: string, fn: (req: { id: string; directory: string; command?: string }) => void) => {
            openShellLog = fn;
            return () => {
              openShellLog = null;
            };
          },
          useDesktopWindowState: () => ({ windowId: 'main' }),
        };
        return { ...actions, useDesktopWindowActions: () => actions };
      }
      if (id === './desktop-theme') {
        return {
          desktopColorWithAlpha: (c: string) => c,
          desktopElevatedPaneStyle: () => ({}),
          desktopGlassDividerColor: () => '#222',
          desktopGlassHoverFill: () => '#222',
          desktopGlassPopoverStyle: () => ({}),
          desktopPalette: () => ({
            background: '#000',
            border: '#222',
            foreground: '#fff',
            mutedForeground: '#888',
            selection: '#333',
            hover: '#222',
            card: '#111',
            buttonSolid: '#333',
            buttonSolidHover: '#444',
            error: '#f00',
            success: '#0f0',
            warning: '#fa0',
          }),
        };
      }
      if (id === './desktop-shell-log') return desktopShellLog;
      if (id === './desktop-shortcuts') {
        return {
          isDesktopTerminalFocused: () => false,
          setDesktopTerminalFocused: () => {},
          subscribeDesktopShortcutCommand: () => () => {},
        };
      }
      if (id === 'radashi') return radashi;
      throw new Error(`Unexpected require: ${id}`);
    };

    vm.runInNewContext(
      `(function(exports, require, module, jsx, setTimeout, clearTimeout) {\n${compiledDock}\n})`,
      { console, Date, Math, Set, Map, JSON, Number, Array, Object, Promise, If: 'If', Each: 'Each' },
    )(dockExports, requireFn, { exports: dockExports }, jsx, setTimeout, clearTimeout);

    const tree = (dockExports.DesktopTerminalDock as () => LazyNode)();
    const snapshot = () => evalNode(tree);
    const findByTestID = (testID: string) => snapshot().find(n => n.props.testID === testID);
    const findByTestIDPrefix = (prefix: string) =>
      snapshot().find(n => typeof n.props.testID === 'string' && n.props.testID.startsWith(prefix));

    return {
      tree,
      snapshot,
      findByTestID,
      findByTestIDPrefix,
      textOf: (testID: string) => nodeText(tree, testID),
      openShellLog: (req: { id: string; directory: string; command?: string }) => openShellLog?.(req),
      releaseDelete: (shellId: string) => deleteResolvers.get(shellId)?.(),
      emitRuntimeEvent: (event: model.RuntimeEvent) => {
        for (const fn of runtimeSubscribers) fn(event);
      },
      activeShells,
      getInfoAfterDelete,
      toasts,
      cleanup: () => {
        for (const fn of cleanups) fn();
      },
    };
  }

  it('shows stopping feedback, transitions to Stopped on 204 without 404 loops, decrements count, and supports inline + SSE stop', async () => {
    const h = mountDock({
      shells: [
        { id: 'sh_1', command: 'bun test --exit-status', output: '49 KB log output\n', deferDelete: true },
        { id: 'sh_2', command: 'cargo watch' },
        { id: 'sh_3', command: 'vite dev' },
      ],
    });

    await settle();
    expect(h.textOf('desktop-terminal-bg-shells-trigger')).toContain('3 chat.workStatus.section.shells');

    // Open sh_1 preview tab
    h.openShellLog({ id: 'sh_1', directory: '/repo', command: 'bun test --exit-status' });
    await settle();

    const stopBtn = h.findByTestIDPrefix('desktop-shell-log-stop-');
    expect(stopBtn).toBeDefined();
    expect(stopBtn?.props.disabled).toBe(false);
    expect(h.textOf(String(stopBtn?.props.testID))).toContain('chat.workStatus.shell.stop');
    expect(h.findByTestIDPrefix('desktop-shell-log-reload-')).toBeDefined();

    // Press Stop shell -> enters visible stopping state immediately while DELETE is in flight
    (stopBtn?.props.onPress as () => void)();
    await settle(10);

    const stoppingBtn = h.findByTestIDPrefix('desktop-shell-log-stop-');
    expect(stoppingBtn?.props.disabled).toBe(true);
    expect(h.textOf(String(stoppingBtn?.props.testID))).toContain('chat.workStatus.shell.stopping');

    // Release DELETE (204 No Content, OpenCode deletes record immediately)
    h.releaseDelete('sh_1');
    await settle(40);

    // Tab settles to Stopped, stop & reload buttons disappear, and count decrements 3 -> 2
    expect(h.findByTestIDPrefix('desktop-shell-log-stop-')).toBeUndefined();
    expect(h.findByTestIDPrefix('desktop-shell-log-reload-')).toBeUndefined();
    expect(h.snapshot().some(n => n.children.includes('chat.workStatus.shell.stopped'))).toBe(true);
    expect(h.textOf('desktop-terminal-bg-shells-trigger')).toContain('2 chat.workStatus.section.shells');
    expect(h.getInfoAfterDelete).toEqual([]);

    // Inline stop from the Background commands popover for sh_2 decrements 2 -> 1
    const inlineStop2 = h.findByTestID('desktop-terminal-bg-shell-stop-sh_2');
    expect(inlineStop2).toBeDefined();
    (inlineStop2?.props.onPress as () => void)();
    await settle(30);
    expect(h.textOf('desktop-terminal-bg-shells-trigger')).toContain('1 chat.workStatus.section.shells');
    expect(h.findByTestID('desktop-terminal-bg-shell-stop-sh_2')).toBeUndefined();

    // External SSE shell.deleted for sh_3 immediately settles the remaining shell (1 -> 0)
    h.activeShells.delete('sh_3');
    h.emitRuntimeEvent({
      key: 'global',
      type: 'shell.deleted',
      directory: '/repo',
      body: { id: 'sh_3' },
    });
    await settle(20);
    expect(h.textOf('desktop-terminal-bg-shells-trigger')).toBe('chat.workStatus.section.shells');
    h.cleanup();
  });

  it('re-enables Stop shell and shows an error toast when DELETE fails', async () => {
    const h = mountDock({
      shells: [{ id: 'sh_fail', command: 'sleep 999', failDelete: true }],
    });

    await settle();
    h.openShellLog({ id: 'sh_fail', directory: '/repo', command: 'sleep 999' });
    await settle();

    const stopBtn = h.findByTestIDPrefix('desktop-shell-log-stop-');
    expect(stopBtn).toBeDefined();
    (stopBtn?.props.onPress as () => void)();
    await settle(40);

    const recoveredBtn = h.findByTestIDPrefix('desktop-shell-log-stop-');
    expect(recoveredBtn).toBeDefined();
    expect(recoveredBtn?.props.disabled).toBe(false);
    expect(h.textOf(String(recoveredBtn?.props.testID))).toContain('chat.workStatus.shell.stop');
    expect(h.toasts).toEqual([{ title: 'chat.workStatus.shell.stopFailed', kind: 'error' }]);
    h.cleanup();
  });
});
