import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import * as questionAutoDelegateData from '../ui/src/lib/questionAutoDelegateData';
import * as model from './model';
import * as questionDelegateModel from './question-delegate-model';
import { createTestNshRuntime } from './kit/test-signals';
import type { QuestionRequest } from '../ui/src/types/question';

type Element = { type: unknown; props: Record<string, unknown>; children: unknown[] };

type FakeRuntime = {
  id: string;
  connection: () => { id: string; url: string; authorizationID?: string | null };
  captureHostOperation: () => {
    current: () => boolean;
    request: (path: string, method?: string, body?: unknown) => Promise<unknown>;
  };
};

function createDelegateFixture(options: { desktop?: boolean; lifecycleState?: 'active' | 'inactive' | 'background' } = {}) {
  const cleanups: Array<() => void> = [];
  const timings: Array<{ to: number; opts: Record<string, unknown> }> = [];
  const rt = createTestNshRuntime();
  let currentLifecycle = options.lifecycleState ?? 'active';
  let activeRuntime: FakeRuntime | null = null;
  let fallbackConnection: { id: string; url: string; authorizationID?: string | null } | null = null;
  let fallbackRequest: (path: string, method?: string, body?: unknown) => Promise<unknown> = async () => ({});

  const h = (type: unknown, props: Element['props'] | null, ...children: unknown[]): Element => ({
    type,
    props: props ?? {},
    children,
  });

  const createAnimatedValue = (initial: number) => {
    const val = {
      value: initial,
      set: (next: number) => { val.value = next; },
      timing: (to: number, opts: Record<string, unknown>) => {
        timings.push({ to, opts });
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
    };
    return val;
  };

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
    };
  };
  const createTimeout = () => {
    let handle: ReturnType<typeof setTimeout> | undefined;
    return {
      clear: () => { if (handle !== undefined) { clearTimeout(handle); handle = undefined; } },
      schedule: (fn: () => void, ms: number) => {
        if (handle !== undefined) clearTimeout(handle);
        handle = setTimeout(() => { handle = undefined; fn(); }, ms);
      },
    };
  };

  const imports: Record<string, unknown> = {
    nsh: {
      cleanup: (fn: () => void) => cleanups.push(fn),
      computed: rt.computed,
      createAnimatedValue,
      effect: rt.effect,
      lifecycle: () => currentLifecycle,
      platform: { os: options.desktop ? 'macos' : 'ios', desktop: options.desktop === true },
      reduceMotion: () => false,
      signal: rt.signal,
      Text: 'Text',
      untracked: rt.untracked,
      View: 'View',
    },
    'nsh/base': { Button: 'Button' },
    '../ui/src/lib/questionAutoDelegateData': questionAutoDelegateData,
    './i18n': { t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key) },
    './kit': { createQueryClient, createTimeout },
    './model': model,
    './question-delegate-model': questionDelegateModel,
    './state': {
      app: { connection: () => (activeRuntime ? activeRuntime.connection() : fallbackConnection) },
      captureHostOperation: () =>
        activeRuntime
          ? activeRuntime.captureHostOperation()
          : { current: () => true, request: (p: string, m?: string, b?: unknown) => fallbackRequest(p, m, b) },
      resolveActiveHostRuntime: () => activeRuntime,
    },
  };

  const dir = path.dirname(fileURLToPath(import.meta.url));
  const loadModule = (filename: string) => {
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
          if (!(name in imports)) throw new Error(`Unbound ${filename} import: ${name}`);
          return imports[name];
        },
        h,
        If: 'If',
        Each: 'Each',
        Date,
        JSON,
        Map,
        Set,
        Object,
        Math,
        Number,
        Promise,
        encodeURIComponent,
        setTimeout,
        clearTimeout,
      },
      { filename: fullPath },
    );
    return modExports;
  };

  imports['./question-delegate-store'] = loadModule('question-delegate-store.ts');
  const modExports = loadModule('question-delegate.tsx');

  const expand = (value: unknown): Element[] => {
    if (Array.isArray(value)) return value.flatMap(expand);
    if (!value || typeof value !== 'object' || !('type' in value)) return [];
    const node = value as Element;
    if (typeof node.type === 'function') {
      const merged = node.children.length > 0 ? { ...node.props, children: node.children } : node.props;
      return expand((node.type as (props: Record<string, unknown>) => unknown)(merged));
    }
    if (node.type === 'If') {
      return expand(node.props.when ? node.children : node.props.else);
    }
    return [node, ...node.children.flatMap(expand)];
  };

  return {
    exports: modExports as {
      createQuestionDelegation: (q: () => QuestionRequest) => Record<string, unknown>;
      observeQuestionAutoReplies: (listener: (req: unknown) => void) => () => void;
      onQuestionDelegateEvent: (event: model.RuntimeEvent) => void;
      QuestionDelegateStatus: (props: { delegation: unknown }) => Element;
    },
    expand,
    timings,
    cleanups,
    setRuntime: (rt: FakeRuntime | null) => { activeRuntime = rt; },
    setLifecycle: (state: 'active' | 'inactive' | 'background') => { currentLifecycle = state; },
    setFallback: (conn: { id: string; url: string; authorizationID?: string | null } | null, req?: typeof fallbackRequest) => {
      fallbackConnection = conn;
      if (req) fallbackRequest = req;
    },
  };
}

const makeSnapshot = (patch: Record<string, unknown> = {}) => ({
  epoch: 'qad-epoch-1',
  revision: 1,
  serverNow: Date.now(),
  enabled: true,
  delayMs: 30_000,
  coverage: { state: 'ready', failedDirectories: [] },
  requests: [],
  ...patch,
});

const questionReq: QuestionRequest = {
  id: 'frm_q1',
  sessionID: 'ses_1',
  questions: [{ header: 'Confirm', question: 'Proceed?', options: [{ label: 'Yes', description: '' }] }],
};

describe('QuestionDelegateStatus desktop reuse & countdown progress bar', () => {
  it('reuses mobile countdown caption and progress bar styling with explicit left transformOrigin on desktop', () => {
    const fixture = createDelegateFixture({ desktop: true, lifecycleState: 'inactive' });
    const now = Date.now();
    const delegation = {
      unsupported: () => false,
      view: () => ({ countdown: true, status: null, alert: null, action: null }),
      deadline: () => now + 24_000,
      delayMs: () => 30_000,
      busy: () => false,
      retry: vi.fn(),
    };

    const nodes = fixture.expand(fixture.exports.QuestionDelegateStatus({ delegation }));
    const countdown = nodes.find(n => n.props.testID === 'question-delegate-countdown');
    const caption = nodes.find(n => n.props.testID === 'question-delegate-caption');
    const track = nodes.find(n => n.props.testID === 'question-delegate-progress-track');
    const bar = nodes.find(n => n.props.testID === 'question-delegate-progress-bar');

    expect(countdown?.props.class).toBe('min-w-0 gap-1');
    expect(caption?.props.class).toBe('text-xs text-muted-foreground');
    expect(track?.props.class).toBe('h-1 w-full overflow-hidden rounded-full bg-foreground/10');
    expect(bar?.props.class).toBe('h-full w-full origin-left rounded-full bg-primary/70');
    expect(bar?.props.style).toMatchObject({ transformOrigin: '0% 50%' });
    // Desktop visible-but-unfocused ('inactive') window still animates the draining progress bar.
    expect(fixture.timings.length).toBeGreaterThan(0);
    expect(fixture.timings[0]!.to).toBe(0);
    expect(fixture.timings[0]!.opts).toMatchObject({ easing: 'linear' });
  });

  it('uses compact desktop hoverable retry button while preserving mobile touch height', () => {
    const retryView = {
      countdown: false,
      status: null,
      alert: 'chat.questionDelegate.pauseFailed',
      action: { label: 'chat.questionDelegate.retry', retryPause: true },
    };
    const delegation = {
      unsupported: () => false,
      view: () => retryView,
      deadline: () => Date.now() + 30_000,
      delayMs: () => 30_000,
      busy: () => false,
      retry: vi.fn(),
    };

    const desktopFixture = createDelegateFixture({ desktop: true });
    const desktopBtn = desktopFixture
      .expand(desktopFixture.exports.QuestionDelegateStatus({ delegation }))
      .find(n => n.props.testID === 'question-delegate-retry');
    expect(String(desktopBtn?.props.class)).toContain('min-h-7');
    expect(String(desktopBtn?.props.class)).toContain('hover:bg-accent');

    const mobileFixture = createDelegateFixture({ desktop: false });
    const mobileBtn = mobileFixture
      .expand(mobileFixture.exports.QuestionDelegateStatus({ delegation }))
      .find(n => n.props.testID === 'question-delegate-retry');
    expect(String(mobileBtn?.props.class)).toContain('min-h-9');
  });

  it('isolates snapshots, events, and auto-reply listeners across multiple active desktop hosts', async () => {
    const fixture = createDelegateFixture({ desktop: true, lifecycleState: 'inactive' });
    const hostACalls: string[] = [];
    const hostBCalls: string[] = [];
    let hostARev = 1;
    let hostASettled = false;

    const hostA: FakeRuntime = {
      id: 'local',
      connection: () => ({ id: 'local', url: 'http://127.0.0.1:3001', authorizationID: null }),
      captureHostOperation: () => ({
        current: () => true,
        request: async (p: string) => {
          hostACalls.push(p);
          return makeSnapshot({
            epoch: 'qad-a',
            revision: hostARev,
            requests: [
              {
                requestID: 'frm_q1',
                sessionID: 'ses_1',
                directory: '/repo-a',
                questionCount: 1,
                state: hostASettled ? 'settled' : 'counting',
                deadlineAt: hostASettled ? null : Date.now() + 25_000,
                pauseReason: null,
                submittedBy: hostASettled ? 'auto' : null,
                resolution: hostASettled ? 'replied' : null,
              },
            ],
          });
        },
      }),
    };

    const hostB: FakeRuntime = {
      id: 'ssh:b',
      connection: () => ({ id: 'ssh:b', url: 'http://127.0.0.1:4002', authorizationID: null }),
      captureHostOperation: () => ({
        current: () => true,
        request: async (p: string) => {
          hostBCalls.push(p);
          return makeSnapshot({ epoch: 'qad-b', revision: 1, enabled: false, requests: [] });
        },
      }),
    };

    const autoRepliedA = vi.fn();
    const autoRepliedB = vi.fn();

    fixture.setRuntime(hostA);
    const stopA = fixture.exports.observeQuestionAutoReplies(autoRepliedA);
    const delA = fixture.exports.createQuestionDelegation(() => questionReq);

    fixture.setRuntime(hostB);
    const stopB = fixture.exports.observeQuestionAutoReplies(autoRepliedB);
    const delB = fixture.exports.createQuestionDelegation(() => questionReq);

    await new Promise(resolve => setTimeout(resolve, 0));

    expect((delA.view as () => { countdown: boolean })().countdown).toBe(true);
    expect((delB.view as () => { countdown: boolean; status: string })()).toMatchObject({
      countdown: false,
      status: 'chat.questionDelegate.disabled',
    });

    // Global event on Host A refreshes Host A only and triggers only Host A's auto-reply listener.
    hostARev = 2;
    hostASettled = true;
    const bCallsBefore = hostBCalls.length;
    fixture.setRuntime(hostA);
    fixture.exports.onQuestionDelegateEvent({
      key: 'global',
      type: 'yuri:question-auto-delegate-changed',
      body: { epoch: 'qad-a', revision: 2 },
      directory: '',
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(hostBCalls.length).toBe(bCallsBefore);
    expect(autoRepliedA).toHaveBeenCalledTimes(1);
    expect(autoRepliedB).not.toHaveBeenCalled();

    stopA();
    stopB();
  });

  it('wires delegation, auto-reply toast, and global event fan-out on desktop', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const chatSource = readFileSync(path.join(dir, 'desktop-chat.tsx'), 'utf8');
    const poolSource = readFileSync(path.join(dir, 'desktop-host-pool.ts'), 'utf8');

    expect(chatSource).toContain('<BlockingRequests');
    expect(chatSource).toContain('delegation={session && !remote}');
    expect(chatSource).toContain('onNotice={m =>');
    expect(poolSource).toContain("import { onQuestionDelegateEvent } from './question-delegate-store'");
    expect(poolSource).toContain('runWithHostRuntime(instance, () => onQuestionDelegateEvent(event))');
  });

  it('skips /pause requests and avoids pauseFailed when auto-delegate is disabled', async () => {
    const fixture = createDelegateFixture({ desktop: true, lifecycleState: 'active' });
    const calls: Array<{ path: string; method?: string }> = [];
    const host: FakeRuntime = {
      id: 'local',
      connection: () => ({ id: 'local', url: 'http://127.0.0.1:3001', authorizationID: null }),
      captureHostOperation: () => ({
        current: () => true,
        request: async (p: string, method?: string) => {
          calls.push({ path: p, method });
          return makeSnapshot({
            epoch: 'qad-off',
            revision: 1,
            enabled: false,
            requests: [
              {
                requestID: 'frm_q1',
                sessionID: 'ses_1',
                directory: '/repo',
                questionCount: 1,
                state: 'disabled',
                deadlineAt: null,
                pauseReason: null,
                submittedBy: null,
                resolution: null,
              },
            ],
          });
        },
      }),
    };

    fixture.setRuntime(host);
    const del = fixture.exports.createQuestionDelegation(() => questionReq);
    await new Promise(resolve => setTimeout(resolve, 0));

    const callsAfterLoad = calls.length;
    (del.interaction as () => void)();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(calls.slice(callsAfterLoad).some(c => c.path.includes('/pause'))).toBe(false);
    expect((del.view as () => unknown)()).toEqual({
      countdown: false,
      status: 'chat.questionDelegate.disabled',
      alert: null,
      action: null,
    });
  });

  it('clears a real pause failure on disable and resumes counting after re-enable', async () => {
    const fixture = createDelegateFixture({ desktop: true });
    let revision = 1;
    fixture.setRuntime({
      id: 'local',
      connection: () => ({ id: 'local', url: 'http://127.0.0.1:3002' }),
      captureHostOperation: () => ({
        current: () => true,
        request: async path => {
          if (path.endsWith('/pause')) throw new Error('offline');
          return makeSnapshot({ revision, enabled: revision !== 2 });
        },
      }),
    });
    const del = fixture.exports.createQuestionDelegation(() => questionReq);
    const view = del.view as () => unknown;
    const refresh = async () => {
      fixture.exports.onQuestionDelegateEvent({
        key: 'global', type: 'yuri:question-auto-delegate-changed', directory: '',
        body: { epoch: 'qad-epoch-1', revision: ++revision },
      });
      await new Promise(resolve => setTimeout(resolve, 0));
    };
    await new Promise(resolve => setTimeout(resolve, 0));
    (del.interaction as () => void)();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(view()).toMatchObject({ alert: 'chat.questionDelegate.pauseFailed', action: { retryPause: true } });
    await refresh();
    expect(view()).toMatchObject({ status: 'chat.questionDelegate.disabled', alert: null, action: null });
    await refresh();
    expect(view()).toMatchObject({ countdown: true, alert: null, action: null });
  });

  it.each(['disabled', 'network error'])('reconciles an early pause (%s) with the disabled snapshot', async outcome => {
    const fixture = createDelegateFixture({ desktop: true, lifecycleState: 'active' });
    let resolveInitialLoad!: (value: unknown) => void;
    // Defer first GET so snapshot is not yet adopted when interaction() fires
    let getCount = 0;
    let pauses = 0;
    const deferredHost: FakeRuntime = {
      id: 'local',
      connection: () => ({ id: 'local', url: 'http://127.0.0.1:3002', authorizationID: null }),
      captureHostOperation: () => ({
        current: () => true,
        request: async (p: string, method?: string) => {
          if (method === 'POST' && p.endsWith('/pause')) {
            pauses++;
            if (outcome === 'network error') throw new Error('offline');
            return {
              outcome: 'disabled',
              snapshot: makeSnapshot({
                epoch: 'qad-race',
                revision: 2,
                enabled: false,
                requests: [],
              }),
            };
          }
          getCount += 1;
          if (getCount === 1) {
            return await new Promise(resolve => {
              resolveInitialLoad = resolve;
            });
          }
          return makeSnapshot({
            epoch: 'qad-race',
            revision: 2,
            enabled: false,
            requests: [],
          });
        },
      }),
    };

    fixture.setRuntime(deferredHost);
    const del = fixture.exports.createQuestionDelegation(() => questionReq);
    (del.interaction as () => void)();
    await new Promise(resolve => setTimeout(resolve, 0));
    resolveInitialLoad(
      makeSnapshot({
        epoch: 'qad-race',
        revision: 1,
        enabled: false,
        requests: [],
      }),
    );
    await new Promise(resolve => setTimeout(resolve, 0));

    (del.interaction as () => void)();
    expect(pauses).toBe(1);
    expect((del.view as () => unknown)()).toEqual({
      countdown: false, status: 'chat.questionDelegate.disabled', alert: null, action: null,
    });
  });
});
