import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import * as permissionRules from '../ui/src/sync/permission-rules';
import * as model from './model';
import { createTestNshRuntime } from './kit/test-signals';

type FakeRuntime = {
  connection: () => { id: string; url: string; authorizationID?: string | null };
  sessions: () => Array<{ id: string; parentID?: string | null }>;
  captureHostOperation: (remote?: unknown) => {
    current: () => boolean;
    request: (reqPath: string, method?: string, body?: unknown) => Promise<unknown>;
  };
};

type LoadedModule = typeof import('./permission-auto-accept');

function createPermissionFixture() {
  const cleanups: Array<() => void> = [];
  const rt = createTestNshRuntime();
  let activeRuntime: FakeRuntime | null = null;
  let fallbackConnection: { id: string; url: string; authorizationID?: string | null } | null = null;
  let fallbackSessions: Array<{ id: string; parentID?: string | null }> = [];
  let fallbackRequest: (reqPath: string, method?: string, body?: unknown) => Promise<unknown> = async () => ({});

  const createQueryClient = () => {
    const cache = new Map<string, { invalid: boolean; promise?: Promise<unknown> }>();
    const keyOf = (key: unknown[]) => JSON.stringify(key);
    return {
      fetch: async <T>(key: unknown[], loader: () => Promise<T>, opts?: { force?: boolean }) => {
        const k = keyOf(key);
        const entry = cache.get(k);
        if (!opts?.force && entry && !entry.invalid && entry.promise) return entry.promise as Promise<T>;
        const promise = loader();
        cache.set(k, { invalid: false, promise });
        return promise;
      },
      invalidateQueries: (prefix?: unknown[]) => {
        if (!prefix) {
          for (const entry of cache.values()) entry.invalid = true;
          return;
        }
        const rawPrefix = JSON.stringify(prefix);
        for (const [k, entry] of cache.entries()) {
          if (k === rawPrefix) entry.invalid = true;
        }
      },
      clear: () => cache.clear(),
    };
  };

  const imports: Record<string, unknown> = {
    nsh: {
      cleanup: (fn: () => void) => cleanups.push(fn),
      computed: rt.computed,
      effect: rt.effect,
      signal: rt.signal,
      untracked: rt.untracked,
    },
    '../ui/src/sync/permission-rules': permissionRules,
    './kit': { createQueryClient },
    './model': model,
    './runtime': {
      query: (directory: string) => `location%5Bdirectory%5D=${encodeURIComponent(directory)}`,
    },
    './state': {
      app: {
        connection: () => fallbackConnection,
        sessions: () => fallbackSessions,
      },
      captureHostOperation: () => ({
        current: () => fallbackConnection !== null,
        request: (reqPath: string, method?: string, body?: unknown) => fallbackRequest(reqPath, method, body),
      }),
      resolveActiveHostRuntime: () => activeRuntime,
    },
  };

  const dir = path.dirname(fileURLToPath(import.meta.url));
  const sourcePath = path.join(dir, 'permission-auto-accept.ts');
  const transpiled = ts.transpileModule(readFileSync(sourcePath, 'utf8'), {
    fileName: sourcePath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  const mod: { exports: Partial<LoadedModule> } = { exports: {} };
  vm.runInNewContext(transpiled, {
    exports: mod.exports,
    module: mod,
    require: (specifier: string) => {
      if (!(specifier in imports)) throw new Error(`Unexpected import: ${specifier}`);
      return imports[specifier];
    },
  }, { filename: sourcePath });

  const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  return {
    rt,
    mod: mod.exports as LoadedModule,
    flush,
    dispose: () => { while (cleanups.length) cleanups.pop()?.(); },
    setRuntime: (runtime: FakeRuntime | null) => { activeRuntime = runtime; },
    setFallback: (
      connection: { id: string; url: string; authorizationID?: string | null } | null,
      request: (reqPath: string, method?: string, body?: unknown) => Promise<unknown>,
      sessions: Array<{ id: string; parentID?: string | null }> = [],
    ) => {
      fallbackConnection = connection;
      fallbackRequest = request;
      fallbackSessions = sessions;
    },
  };
}

describe('permission-auto-accept NSH controller', () => {
  it('hides toggle when OpenCode v2 resolved agent permissions are all-allowed and shows when switching to an agent with ask', async () => {
    const f = createPermissionFixture();
    const calls: string[] = [];
    const agentID = f.rt.signal<string | undefined>('build');
    const active = f.rt.signal(true);

    f.setFallback(
      { id: 'host-1', url: 'http://127.0.0.1:3456' },
      async (reqPath) => {
        calls.push(reqPath);
        if (reqPath === '/api/permission-auto-accept') return { sessions: {} };
        if (reqPath.startsWith('/api/agent?')) {
          return {
            data: [
              {
                id: 'build',
                name: 'Build',
                mode: 'primary',
                permissions: [
                  ...permissionRules.OPENCODE_V2_DEFAULT_AGENT_PERMISSIONS,
                  { action: '*', resource: '*', effect: 'allow' },
                ],
              },
              {
                id: 'review',
                name: 'Review',
                mode: 'primary',
                permissions: [
                  ...permissionRules.OPENCODE_V2_DEFAULT_AGENT_PERMISSIONS,
                  { action: '*', resource: '*', effect: 'allow' },
                  { action: 'shell', resource: '*', effect: 'ask' },
                ],
              },
            ],
          };
        }
        if (reqPath.startsWith('/api/config?')) return [];
        throw new Error(`Unexpected path: ${reqPath}`);
      },
    );

    const controller = f.mod.createSessionPermissionAutoAccept({
      sessionID: () => 'ses_1',
      directory: () => '/workspace/yuri',
      active,
      agentID,
    });

    await f.flush();
    expect(controller.visible()).toBe(false);
    expect(controller.evaluation().known).toBe(true);
    expect(controller.evaluation().allAllowed).toBe(true);

    // Switching to an agent with an explicit `ask` rule reveals the toggle immediately.
    agentID.set('review');
    expect(controller.visible()).toBe(true);
    expect(controller.enabled()).toBe(true);

    // Switching back to the all-allowed agent hides it again.
    agentID.set('build');
    expect(controller.visible()).toBe(false);
    expect(calls).toContain('/api/permission-auto-accept');
    f.dispose();
  });

  it('shows toggle for OpenCode v2 default build permissions (.env ask), toggles via PUT, rolls back on failure, and syncs SSE updates', async () => {
    const f = createPermissionFixture();
    let failNextPut = false;
    const putCalls: Array<{ reqPath: string; body: unknown }> = [];

    f.setFallback(
      { id: 'host-1', url: 'http://127.0.0.1:3456' },
      async (reqPath, method = 'GET', body) => {
        if (reqPath === '/api/permission-auto-accept') {
          return { sessions: { ses_parent: false } };
        }
        if (reqPath === '/api/permission-auto-accept/sessions/ses_child' && method === 'PUT') {
          putCalls.push({ reqPath, body });
          if (failNextPut) throw new Error('network_error');
          const enabled = (body as { enabled: boolean }).enabled;
          return { sessions: { ses_parent: false, ses_child: enabled } };
        }
        if (reqPath.startsWith('/api/agent?')) {
          return {
            data: [
              {
                id: 'build',
                name: 'Build',
                mode: 'primary',
                permissions: [...permissionRules.OPENCODE_V2_DEFAULT_AGENT_PERMISSIONS],
              },
            ],
          };
        }
        if (reqPath.startsWith('/api/config?')) return [];
        throw new Error(`Unexpected path: ${reqPath}`);
      },
      [{ id: 'ses_child', parentID: 'ses_parent' }],
    );

    const controller = f.mod.createSessionPermissionAutoAccept({
      sessionID: () => 'ses_child',
      directory: () => '/workspace/yuri',
      active: () => true,
      agentID: () => 'build',
    });

    await f.flush();
    expect(controller.visible()).toBe(true);
    // Inherits parent's explicit `false`.
    expect(controller.enabled()).toBe(false);

    // Toggle on -> PUT succeeds and adopts returned snapshot.
    const ok = await controller.toggle();
    expect(ok).toBe(true);
    expect(putCalls).toEqual([
      {
        reqPath: '/api/permission-auto-accept/sessions/ses_child',
        body: { enabled: true, directory: '/workspace/yuri' },
      },
    ]);
    expect(controller.enabled()).toBe(true);

    // Failed PUT keeps previous authoritative value (`true`) and returns `false`.
    failNextPut = true;
    const failed = await controller.toggle();
    expect(failed).toBe(false);
    expect(controller.enabled()).toBe(true);

    // Live SSE update from another device/window immediately updates state.
    f.mod.onPermissionAutoAcceptEvent({
      key: 'global',
      type: 'yuri:permission-auto-accept.updated',
      directory: '',
      body: { sessions: { ses_parent: false, ses_child: false } },
    });
    expect(controller.enabled()).toBe(false);
    f.dispose();
  });

  it('stays hidden and avoids /api/agent or /api/config requests when Host does not support /api/permission-auto-accept', async () => {
    const f = createPermissionFixture();
    const calls: string[] = [];

    f.setFallback(
      { id: 'host-legacy', url: 'http://127.0.0.1:3456' },
      async (reqPath) => {
        calls.push(reqPath);
        if (reqPath === '/api/permission-auto-accept') return { data: [] };
        throw new Error(`Should not be called: ${reqPath}`);
      },
    );

    const controller = f.mod.createSessionPermissionAutoAccept({
      sessionID: () => 'ses_legacy',
      directory: () => '/workspace/yuri',
      active: () => true,
      agentID: () => 'build',
    });

    await f.flush();
    expect(controller.visible()).toBe(false);
    expect(calls).toEqual(['/api/permission-auto-accept']);
    f.dispose();
  });

  it('refreshes OpenCode v2 rules on agent.updated event and reveals/hides toggle dynamically', async () => {
    const f = createPermissionFixture();
    let allowAll = true;

    f.setFallback(
      { id: 'host-live', url: 'http://127.0.0.1:3456' },
      async (reqPath) => {
        if (reqPath === '/api/permission-auto-accept') return { sessions: {} };
        if (reqPath.startsWith('/api/agent?')) {
          return {
            data: [
              {
                id: 'build',
                name: 'Build',
                mode: 'primary',
                permissions: allowAll
                  ? [{ action: '*', resource: '*', effect: 'allow' }]
                  : [...permissionRules.OPENCODE_V2_DEFAULT_AGENT_PERMISSIONS],
              },
            ],
          };
        }
        if (reqPath.startsWith('/api/config?')) return [];
        throw new Error(`Unexpected path: ${reqPath}`);
      },
    );

    const controller = f.mod.createSessionPermissionAutoAccept({
      sessionID: () => 'ses_live',
      directory: () => '/workspace/yuri',
      active: () => true,
      agentID: () => 'build',
    });

    await f.flush();
    expect(controller.visible()).toBe(false);

    allowAll = false;
    f.mod.onPermissionAutoAcceptEvent({
      key: 'global',
      type: 'agent.updated',
      directory: '/workspace/yuri',
      body: {},
    });
    await f.flush();
    expect(controller.visible()).toBe(true);
    f.dispose();
  });

  it('wires onPermissionAutoAcceptEvent in desktop-host-pool.ts and application.tsx', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const poolSource = readFileSync(path.join(dir, 'desktop-host-pool.ts'), 'utf8');
    const appSource = readFileSync(path.join(dir, 'application.tsx'), 'utf8');
    expect(poolSource).toContain("import { onPermissionAutoAcceptEvent } from './permission-auto-accept'");
    expect(poolSource).toContain('runWithHostRuntime(instance, () => onPermissionAutoAcceptEvent(event))');
    expect(appSource).toContain("import { onPermissionAutoAcceptEvent } from './permission-auto-accept'");
    expect(appSource).toContain('onPermissionAutoAcceptEvent(event)');
  });

  it('renders desktop and mobile PermissionAutoAcceptToggle with correct visibility, icons, and error reporting', async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const togglePath = path.join(dir, 'permission-auto-accept-toggle.tsx');
    type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
    const h = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Node => ({
      type,
      props: props ?? {},
      children,
    });
    const If = (p: { when: unknown; children?: unknown }) => (p.when ? p.children : null);

    function loadToggle(desktop: boolean) {
      const transpiled = ts.transpileModule(readFileSync(togglePath, 'utf8'), {
        fileName: togglePath,
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.React,
          jsxFactory: 'h',
        },
      }).outputText;

      const feedback = vi.fn();
      const imports: Record<string, unknown> = {
        nsh: { platform: { desktop, os: desktop ? 'macos' : 'ios' }, Text: 'Text' },
        'nsh/base': { Button: 'Button', Tooltip: 'Tooltip' },
        './appearance-colors': { token: (k: string) => `token(${k})` },
        './chat-haptics': { chatPressFeedback: feedback },
        './desktop-motion': { DESKTOP_BTN_TRANSITION: {}, DESKTOP_SOLID_ACTIVE_STYLE: {} },
        './desktop-theme': {
          DESKTOP_GLASS_POPOVER_FADE_CLASS: 'opacity-0',
          DESKTOP_GLASS_POPOVER_TRANSITION: { transitionProperty: 'opacity' },
          desktopColorWithAlpha: (c: string, a: number) => `${c}@${a}`,
          desktopGlassPopoverStyle: () => ({}),
          desktopPalette: () => ({ dark: false, success: '#0a0', foreground: '#111', mutedForeground: '#666' }),
        },
        './Icon': { Icon: 'Icon' },
        './i18n': { t: (k: string) => k },
        './mobile-press-motion': { mobilePressClass: () => 'press' },
        './native-density': { nativeControlScale: 1 },
      };

      const mod: { exports: { PermissionAutoAcceptToggle?: (p: Record<string, unknown>) => Node } } = { exports: {} };
      vm.runInNewContext(transpiled, {
        h,
        If,
        exports: mod.exports,
        module: mod,
        require: (specifier: string) => {
          if (!(specifier in imports)) throw new Error(`Unexpected import: ${specifier}`);
          return imports[specifier];
        },
      }, { filename: togglePath });
      return { Toggle: mod.exports.PermissionAutoAcceptToggle!, feedback };
    }

    const resolveTree = (node: unknown): Node | null => {
      if (!node || typeof node !== 'object') return null;
      const n = node as Node;
      if (typeof n.type === 'function') {
        const out = (n.type as (p: Record<string, unknown>) => unknown)({ ...n.props, children: n.children });
        return Array.isArray(out) ? resolveTree(out[0]) : resolveTree(out);
      }
      return n;
    };

    const { Toggle: DesktopToggle } = loadToggle(true);
    const onToggleError = vi.fn();
    let toggleResult = false;
    const toggle = vi.fn(async () => toggleResult);
    const hiddenTree = resolveTree(DesktopToggle({
      controller: { visible: () => false, enabled: () => true, busy: () => false, toggle },
      onToggleError,
    }));
    expect(hiddenTree).toBeNull();

    const onTree = resolveTree(DesktopToggle({
      controller: { visible: () => true, enabled: () => true, busy: () => false, toggle },
      onToggleError,
    }));
    expect(onTree?.props.testID).toBe('desktop-composer-permission-auto-accept');
    const tooltipNode = onTree?.props.tooltip as Node | undefined;
    expect(tooltipNode?.type).toBe('Tooltip');
    expect((tooltipNode?.children[0] as Node)?.children[0]).toBe('chat.chatInput.permissionAutoAccept.on');
    expect((onTree?.children[0] as Node)?.props.name).toBe('shield-check');

    (onTree?.props.onPress as () => void)();
    await Promise.resolve();
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(onToggleError).toHaveBeenCalledTimes(1);

    const { Toggle: MobileToggle, feedback } = loadToggle(false);
    toggleResult = true;
    const offTree = resolveTree(MobileToggle({
      controller: { visible: () => true, enabled: () => false, busy: () => false, toggle },
      onToggleError,
    }));
    expect(offTree?.props.testID).toBe('composer-permission-auto-accept');
    expect(offTree?.props.accessibilityLabel).toBe('chat.chatInput.permissionAutoAccept.enable');
    expect((offTree?.children[0] as Node)?.props.name).toBe('shield');

    (offTree?.props.onPress as () => void)();
    await Promise.resolve();
    expect(feedback).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveBeenCalledTimes(2);
    expect(onToggleError).toHaveBeenCalledTimes(1);
  });
});
