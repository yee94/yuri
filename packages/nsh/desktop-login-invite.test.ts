import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as settingsSwarmCore from './settings-swarm-core';

type TreeNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: TreeNode[];
};

function makeReactiveRuntime() {
  let currentObserver: (() => void) | null = null;
  let activeCleanups: Array<() => void> | null = null;
  const rootCleanups: Array<() => void> = [];

  const signal = <T,>(initial: T) => {
    let value = initial;
    const subs = new Set<() => void>();
    const read = () => {
      if (currentObserver) subs.add(currentObserver);
      return value;
    };
    read.set = (next: T) => {
      if (Object.is(value, next)) return;
      value = next;
      for (const fn of [...subs]) fn();
    };
    read.update = (fn: (prev: T) => T) => read.set(fn(value));
    return read;
  };

  const untracked = <T,>(fn: () => T) => {
    const prev = currentObserver;
    currentObserver = null;
    try {
      return fn();
    } finally {
      currentObserver = prev;
    }
  };

  const effect = (fn: () => void) => {
    const cleanups: Array<() => void> = [];
    const run = () => {
      while (cleanups.length) cleanups.pop()?.();
      const prevObs = currentObserver;
      const prevCl = activeCleanups;
      currentObserver = run;
      activeCleanups = cleanups;
      try {
        fn();
      } finally {
        currentObserver = prevObs;
        activeCleanups = prevCl;
      }
    };
    rootCleanups.push(() => {
      while (cleanups.length) cleanups.pop()?.();
    });
    run();
  };

  const cleanup = (fn: () => void) => {
    if (activeCleanups) activeCleanups.push(fn);
    else rootCleanups.push(fn);
  };

  const createStore = <T extends Record<string, unknown>>(init: T) => {
    const sigs: Record<string, ReturnType<typeof signal>> = {};
    for (const [k, v] of Object.entries(init)) {
      sigs[k] = signal(v);
    }
    const set = (keyOrPatch: string | Partial<T>, value?: unknown) => {
      if (typeof keyOrPatch === 'string') {
        sigs[keyOrPatch]?.set(value);
      } else {
        for (const [k, v] of Object.entries(keyOrPatch)) {
          sigs[k]?.set(v);
        }
      }
    };
    return [sigs, set] as const;
  };

  const disposeAll = () => {
    while (rootCleanups.length) rootCleanups.pop()?.();
  };

  return { signal, untracked, effect, cleanup, createStore, disposeAll };
}

function collectNodes(node: unknown, out: TreeNode[] = []): TreeNode[] {
  if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
    return out;
  }
  if (typeof node === 'function') {
    collectNodes((node as () => unknown)(), out);
    return out;
  }
  const tree = node as TreeNode;
  if (tree.type === 'If') {
    const when = typeof tree.props.when === 'function' ? (tree.props.when as () => unknown)() : tree.props.when;
    if (when) collectNodes(tree.children, out);
    return out;
  }
  if (tree.type === 'DesktopModalOverlay') {
    const open = typeof tree.props.open === 'function' ? (tree.props.open as () => unknown)() : tree.props.open;
    if (!open) return out;
    out.push(tree);
    collectNodes(tree.children, out);
    return out;
  }
  out.push(tree);
  if (Array.isArray(tree.children)) collectNodes(tree.children, out);
  return out;
}

function collectTexts(node: unknown, out: string[] = []): string[] {
  if (node == null || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectTexts(item, out);
    return out;
  }
  if (typeof node === 'function') {
    collectTexts((node as () => unknown)(), out);
    return out;
  }
  const tree = node as TreeNode;
  if (tree.type === 'If') {
    const when = typeof tree.props.when === 'function' ? (tree.props.when as () => unknown)() : tree.props.when;
    if (when) collectTexts(tree.children, out);
    return out;
  }
  if (tree.type === 'DesktopModalOverlay') {
    const open = typeof tree.props.open === 'function' ? (tree.props.open as () => unknown)() : tree.props.open;
    if (!open) return out;
    collectTexts(tree.children, out);
    return out;
  }
  if (Array.isArray(tree.children)) collectTexts(tree.children, out);
  return out;
}

function findByTestId(root: unknown, testID: string): TreeNode | undefined {
  return collectNodes(root).find(n => n.props?.testID === testID);
}

function loadDesktopLoginInvite(deps: {
  request: (path: string, method?: string, body?: unknown) => Promise<unknown>;
  toast: (message: string, kind?: string) => void;
  openSettings: (opts?: unknown) => void;
}) {
  const rt = makeReactiveRuntime();
  let laneActive = true;
  const laneObj = {
    request: deps.request,
    current: () => laneActive,
  };

  const jsx = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): TreeNode => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity) as TreeNode[],
  });

  const imports: Record<string, unknown> = {
    nsh: {
      cleanup: rt.cleanup,
      effect: rt.effect,
      Text: 'Text',
      untracked: rt.untracked,
      View: 'View',
    },
    'nsh/base': { Button: 'Button' },
    './Icon': { Icon: 'Icon' },
    './i18n': { t: (key: string) => key },
    './kit': {
      createScopeLane: (opts: { active: () => boolean }) => ({
        lane: () => (opts.active() ? laneObj : null),
      }),
      createStore: rt.createStore,
    },
    './settings-swarm-core': settingsSwarmCore,
    './desktop-motion': {
      DESKTOP_CLOSE_ACTIVE_STYLE: {},
      DesktopModalOverlay: 'DesktopModalOverlay',
      DesktopSpinner: 'DesktopSpinner',
      desktopCloseButtonHoverStyle: () => ({}),
    },
    './desktop-state': {
      useDesktopWindowActions: () => ({
        desktopShowToast: deps.toast,
        desktopOpenSettings: deps.openSettings,
      }),
    },
    './desktop-theme': {
      DESKTOP_BUTTON_ACTIVE_STYLE: {},
      desktopButtonHoverStyle: () => ({}),
      desktopButtonStyle: () => ({}),
      desktopColorWithAlpha: () => '#000',
      desktopGlassDividerColor: () => '#111',
      desktopGlassInsetFill: () => '#222',
      desktopGlassModalStyle: () => ({}),
      desktopIconButtonStyle: () => ({}),
      desktopPalette: () => ({
        foreground: '#fff',
        mutedForeground: '#aaa',
        warning: '#fa0',
        error: '#f00',
        dark: true,
      }),
    },
  };

  const filePath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'desktop-login-invite.tsx');
  const source = readFileSync(filePath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      jsxFactory: '__jsx',
      jsxFragmentFactory: '__frag',
    },
  }).outputText;

  const mod = { exports: {} as Record<string, unknown> };
  const fn = vm.runInThisContext(
    `(function(require, module, exports, __jsx, __frag, If) { ${transpiled} })`,
    { filename: filePath },
  ) as (
    req: (id: string) => unknown,
    m: { exports: Record<string, unknown> },
    exp: Record<string, unknown>,
    jsxFn: typeof jsx,
    frag: string,
    ifTag: string,
  ) => void;
  fn(
    id => {
      if (!(id in imports)) throw new Error(`Unmocked import: ${id}`);
      return imports[id];
    },
    mod,
    mod.exports,
    jsx,
    'Fragment',
    'If',
  );

  return {
    DesktopLoginRedeemDialog: mod.exports.DesktopLoginRedeemDialog as (props: {
      login: () => { issuerId: string; ticket: string } | null;
      onClose: () => void;
      pollIntervalMs?: number;
    }) => TreeNode,
    signal: rt.signal,
    dispose: () => {
      laneActive = false;
      rt.disposeAll();
    },
  };
}

describe('DesktopLoginRedeemDialog auto-claim behavior', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('redeems on confirm, removes manual check button, hides joinRequestId/ticket, auto-claims approval, toasts, and closes', async () => {
    vi.useFakeTimers();
    const ticket = 'b'.repeat(64);
    const issuerId = 'a'.repeat(64);
    const calls: Array<{ path: string; method?: string; body?: unknown }> = [];
    const toasts: Array<{ message: string; kind?: string }> = [];
    let claimState: 'pending' | 'active' = 'pending';

    const loaded = loadDesktopLoginInvite({
      request: async (reqPath, method, body) => {
        calls.push({ path: reqPath, method, body });
        if (reqPath === '/api/yuri/swarm/status') {
          return {
            available: true,
            connected: false,
            accountState: calls.some(c => c.path.endsWith('/redeemLoginTicket')) ? 'pending' : 'signed_out',
            ...(calls.some(c => c.path.endsWith('/redeemLoginTicket')) ? { pendingJoinRequestId: 'jr-secret-id-1' } : {}),
            devices: [],
          };
        }
        if (reqPath === '/api/yuri/swarm/account/redeemLoginTicket') {
          return {
            state: 'pending',
            accountId: 'alice',
            networkId: 'net-1',
            joinRequest: {
              requestId: 'jr-secret-id-1',
              appId: 'yuri',
              networkId: 'net-1',
              deviceIdentity: 'dev-b',
              displayName: 'MacBook',
              expiresAt: Date.now() + 60_000,
            },
          };
        }
        if (reqPath === '/api/yuri/swarm/account/claimDecision') {
          return { state: claimState };
        }
        throw new Error(`unexpected ${reqPath}`);
      },
      toast: (message, kind) => toasts.push({ message, kind }),
      openSettings: () => {},
    });

    const loginSig = loaded.signal<{ issuerId: string; ticket: string } | null>({ issuerId, ticket });
    let closedCount = 0;
    const renderRoot = loaded.DesktopLoginRedeemDialog({
      login: () => loginSig(),
      onClose: () => {
        closedCount += 1;
        loginSig.set(null);
      },
      pollIntervalMs: 50,
    });

    // Wait for initial status load
    await vi.advanceTimersByTimeAsync(0);
    const confirmBtn = findByTestId(renderRoot, 'desktop-login-redeem-confirm');
    expect(confirmBtn).toBeTruthy();

    // User clicks confirm
    await (confirmBtn!.props.onPress as () => Promise<void>)();
    await vi.advanceTimersByTimeAsync(0);

    // Pending view is shown WITHOUT manual check button, WITHOUT ticket, and WITHOUT joinRequestId
    expect(findByTestId(renderRoot, 'desktop-login-redeem-pending')).toBeTruthy();
    expect(findByTestId(renderRoot, 'desktop-login-redeem-claim')).toBeUndefined();
    const pendingTexts = collectTexts(renderRoot).join('\n');
    expect(pendingTexts).toContain('settings.swarm.joinPending.section');
    expect(pendingTexts).toContain('settings.swarm.joinPending.description');
    expect(pendingTexts).not.toContain('settings.swarm.joinPending.check');
    expect(pendingTexts).not.toContain('jr-secret-id-1');
    expect(pendingTexts).not.toContain(ticket);

    // First auto-claim poll sees pending (silent, no toast)
    await vi.advanceTimersByTimeAsync(50);
    expect(calls.filter(c => c.path === '/api/yuri/swarm/account/claimDecision')).toHaveLength(1);
    expect(toasts).toHaveLength(0);
    expect(closedCount).toBe(0);

    // Approver approves -> next automatic poll claims active, shows toast, and closes dialog automatically!
    claimState = 'active';
    await vi.advanceTimersByTimeAsync(50);
    expect(calls.filter(c => c.path === '/api/yuri/swarm/account/claimDecision')).toHaveLength(2);
    expect(toasts).toEqual([{ message: 'settings.swarm.account.signedInToast', kind: 'success' }]);
    expect(closedCount).toBe(1);

    // No further polling after dialog closes
    await vi.advanceTimersByTimeAsync(500);
    expect(calls.filter(c => c.path === '/api/yuri/swarm/account/claimDecision')).toHaveLength(2);
    loaded.dispose();
  });

  it('recovers existing gateway pendingJoinRequestId on open, allows closing without blocking, and stops foreground polling on close or rejection', async () => {
    vi.useFakeTimers();
    const ticket = 'd'.repeat(64);
    const issuerId = 'a'.repeat(64);
    const claimIds: string[] = [];
    let claimResult: 'pending' | 'rejected' | 'signed_out' = 'pending';

    const loaded = loadDesktopLoginInvite({
      request: async (reqPath, _method, body) => {
        if (reqPath === '/api/yuri/swarm/status') {
          return {
            available: true,
            connected: false,
            accountState: claimResult,
            ...(claimResult === 'pending' ? { pendingJoinRequestId: 'jr-existing-99' } : {}),
            devices: [],
          };
        }
        if (reqPath === '/api/yuri/swarm/account/claimDecision') {
          claimIds.push(String((body as { joinRequestId?: string })?.joinRequestId ?? ''));
          if (claimResult === 'signed_out') throw Object.assign(new Error('not_found'), { status: 404 });
          return { state: claimResult };
        }
        throw new Error(`unexpected ${reqPath}`);
      },
      toast: () => {},
      openSettings: () => {},
    });

    const loginSig = loaded.signal<{ issuerId: string; ticket: string } | null>({ issuerId, ticket });
    let closedCount = 0;
    const renderRoot = loaded.DesktopLoginRedeemDialog({
      login: () => loginSig(),
      onClose: () => {
        closedCount += 1;
        loginSig.set(null);
      },
      pollIntervalMs: 50,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(findByTestId(renderRoot, 'desktop-login-redeem-pending')).toBeTruthy();
    expect(findByTestId(renderRoot, 'desktop-login-redeem-claim')).toBeUndefined();
    expect(collectTexts(renderRoot).join('\n')).not.toContain('jr-existing-99');

    // Auto-claim uses gateway's pendingJoinRequestId
    await vi.advanceTimersByTimeAsync(50);
    expect(claimIds).toEqual(['jr-existing-99']);

    // Closing dialog works immediately (no extra cancel button) and stops foreground polling
    const closeBtn = findByTestId(renderRoot, 'desktop-login-redeem-pending-close');
    expect(closeBtn).toBeTruthy();
    (closeBtn!.props.onPress as () => void)();
    expect(closedCount).toBe(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(claimIds).toEqual(['jr-existing-99']);

    // Reopen and receive rejected -> exits pending and displays rejected message
    claimResult = 'pending';
    loginSig.set({ issuerId, ticket });
    await vi.advanceTimersByTimeAsync(0);
    expect(findByTestId(renderRoot, 'desktop-login-redeem-pending')).toBeTruthy();

    claimResult = 'rejected';
    await vi.advanceTimersByTimeAsync(50);
    expect(findByTestId(renderRoot, 'desktop-login-redeem-pending')).toBeUndefined();
    const errNode = findByTestId(renderRoot, 'desktop-login-redeem-error');
    expect(collectTexts(errNode).join('')).toContain('settings.swarm.joinPending.rejected');

    const claimsAtReject = claimIds.length;
    await vi.advanceTimersByTimeAsync(300);
    expect(claimIds.length).toBe(claimsAtReject);
    loginSig.set(null);
    claimResult = 'pending';
    loginSig.set({ issuerId, ticket });
    await vi.advanceTimersByTimeAsync(0);
    expect(findByTestId(renderRoot, 'desktop-login-redeem-pending')).toBeTruthy();
    claimResult = 'signed_out';
    await vi.advanceTimersByTimeAsync(300);
    expect(findByTestId(renderRoot, 'desktop-login-redeem-pending')).toBeUndefined();
    expect(claimIds.length).toBe(claimsAtReject + 1);
    loaded.dispose();
  });
});
