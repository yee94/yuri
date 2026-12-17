import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as model from './model';
import * as questionModel from './question-model';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';

const h = vi.hoisted(() => ({
  call: vi.fn(),
  cleanups: [] as Array<() => void>,
  stops: [] as Array<() => void>,
  depth: 0,
  listeners: new Map<string, Set<(value: unknown) => void>>(),
  storage: new Map<string, string>(),
  setLifecycle: (_value: string) => {},
}));

vi.mock('nsh', () => {
  type Reaction = { run: () => void; deps: Set<Set<Reaction>>; stopped: boolean; dispose?: () => void };
  let current: Reaction | undefined;
  let flushing = false;
  const pending = new Set<Reaction>();
  function flush() {
    if (h.depth || flushing) return;
    flushing = true;
    try {
      while (pending.size) {
        const next = pending.values().next().value!;
        pending.delete(next);
        if (!next.stopped) next.run();
      }
    } finally {
      flushing = false;
    }
  }
  function signal<T>(value: T) {
    const deps = new Set<Reaction>();
    const get = () => {
      if (current) {
        deps.add(current);
        current.deps.add(deps);
      }
      return value;
    };
    const set = (next: T) => {
      if (Object.is(value, next)) return;
      value = next;
      for (const reaction of deps) pending.add(reaction);
      flush();
    };
    return Object.assign(get, { set, update: (work: (previous: T) => T) => set(work(value)) });
  }
  function untracked<T>(work: () => T) {
    const previous = current;
    current = undefined;
    try {
      return work();
    } finally {
      current = previous;
    }
  }
  function effect(work: () => unknown) {
    const reaction: Reaction = {
      deps: new Set(),
      stopped: false,
      run() {
        untracked(() => reaction.dispose?.());
        reaction.dispose = undefined;
        reaction.deps.forEach(deps => deps.delete(reaction));
        reaction.deps.clear();
        const previous = current;
        current = reaction;
        try {
          const dispose = work();
          if (typeof dispose === 'function') reaction.dispose = dispose as () => void;
        } finally {
          current = previous;
        }
      },
    };
    h.stops.push(() => {
      if (reaction.stopped) return;
      reaction.stopped = true;
      pending.delete(reaction);
      reaction.deps.forEach(deps => deps.delete(reaction));
      untracked(() => reaction.dispose?.());
    });
    reaction.run();
  }
  const lifecycle = signal('active');
  h.setLifecycle = lifecycle.set;
  return {
    signal,
    effect,
    untracked,
    lifecycle,
    locale: () => 'en-US',
    platform: { os: 'android', desktop: false },
    openUrl: vi.fn(async () => ({ opened: true })),
    Text: 'Text',
    View: 'View',
    batch: <T>(work: () => T) => {
      h.depth++;
      try {
        return work();
      } finally {
        h.depth--;
        flush();
      }
    },
    cleanup: (work: () => void) => h.cleanups.push(work),
    Storage: {
      getItem: async (key: string) => h.storage.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        h.storage.set(key, value);
      },
    },
    host: {
      available: () => true,
      call: h.call,
      on: (name: string, listener: (value: unknown) => void) => {
        const entries = h.listeners.get(name) ?? new Set();
        entries.add(listener);
        h.listeners.set(name, entries);
        return () => {
          entries.delete(listener);
        };
      },
    },
  };
});

type Element = { type: unknown; props: Record<string, unknown>; children: unknown[] };
type CapturedScope = {
  chat: {
    replyQuestion: (id: string, answers: string[][]) => Promise<void>;
    dismissQuestion: (id: string) => Promise<void>;
    replyPermission: (id: string, decision: 'once' | 'always' | 'reject', note?: string) => Promise<void>;
  };
  disabled: () => boolean;
  perform: (work: () => Promise<void>, failure: (message: string) => void) => Promise<void>;
};

const target = { kind: 'session' as const, id: 's', title: 'Blocking fixture', directory: '/fixture' };
const questionForm = {
  id: 'frm_q1',
  sessionID: 's',
  title: '落地方式',
  metadata: { kind: 'question' },
  fields: [
    {
      key: 'q0',
      type: 'string',
      title: '接下来按哪种方式推进?',
      options: [
        { value: '按方案 A 完整落地', label: '按方案 A 完整落地' },
        { value: '保留现版底部', label: '保留现版底部' },
      ],
    },
  ],
};

const ticks = async () => {
  for (let i = 0; i < 80; i++) await Promise.resolve();
};
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const entries = () => ['A', 'B'].map(id => ({ id, label: id, url: `https://${id.toLowerCase()}.example`, lastUsedAt: 0 }));

let nativeScope: RuntimeScope | null = null;
let selected = 'A';
let revision = 0;
let currentForms: Array<Record<string, unknown>> = [questionForm];
let formReplyHandler: (path: string, method: string, body: Record<string, unknown>) => unknown;

function changeHost(id: string) {
  selected = id;
  nativeScope = { hostID: id, lease: `native-${++revision}` };
}
function background() {
  nativeScope = null;
  h.setLifecycle('background');
}
function foreground() {
  changeHost(selected);
  h.setLifecycle('active');
}

async function mountBlocking() {
  const nsh = await import('nsh');
  const state = await import('./state');
  const [{ createActive }, { createStore }] = await Promise.all([import('./kit/scope'), import('./kit/store')]);
  const kit = { createActive, createStore };
  await state.loadConnections();
  state.runtimeLifecycle();
  const chat = state.createChat(target);
  await chat.draftReady;
  await ticks();

  let capturedQuestionScope: CapturedScope | undefined;
  let autoReplyListener: ((req: { requestID: string }) => void) | undefined;
  const notices: Array<{ kind: string; title: string }> = [];

  const createElement = (type: unknown, props: Element['props'] | null, ...children: unknown[]): Element => ({
    type,
    props: props ?? {},
    children,
  });

  const imports: Record<string, unknown> = {
    nsh,
    'nsh/base': { Button: 'Button', Input: 'Input' },
    './i18n': { t: (key: string) => key },
    './kit': kit,
    './model': model,
    './permission-card': { PermissionCard: () => null },
    './question-card': {
      QuestionCard: (props: { item: () => unknown; scope: CapturedScope }) => {
        capturedQuestionScope = props.scope;
        return createElement('QuestionCard', { item: props.item(), scope: props.scope });
      },
    },
    './question-delegate': {
      observeQuestionAutoReplies: (listener: (req: { requestID: string }) => void) => {
        autoReplyListener = listener;
        return () => {
          if (autoReplyListener === listener) autoReplyListener = undefined;
        };
      },
    },
    './question-model': questionModel,
    './state': state,
  };

  const dir = path.dirname(fileURLToPath(import.meta.url));
  const fullPath = path.join(dir, 'blocking.tsx');
  const code = ts.transpileModule(readFileSync(fullPath, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'h' },
  }).outputText;
  const modExports: Record<string, unknown> = {};
  vm.runInNewContext(
    code,
    {
      exports: modExports,
      require: (name: string) => {
        if (!(name in imports)) throw new Error(`Unbound blocking.tsx import: ${name}`);
        return imports[name];
      },
      h: createElement,
      If: 'If',
      Each: 'Each',
    },
    { filename: fullPath },
  );

  const BlockingRequests = modExports.BlockingRequests as (props: {
    chat: typeof chat;
    delegation?: boolean;
    onNotice?: (message: { kind: string; title: string }) => void;
  }) => Element;

  const expand = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(expand);
      return;
    }
    if (!value || typeof value !== 'object' || !('type' in value)) return;
    const node = value as Element;
    if (typeof node.type === 'function') {
      expand((node.type as (props: Record<string, unknown>) => unknown)(node.props));
      return;
    }
    if (node.type === 'If') {
      if (node.props.when) expand(node.children);
      return;
    }
    if (node.type === 'Each') {
      const items = Array.isArray(node.props.of) ? node.props.of : [];
      const render = node.children[0] as ((item: () => unknown) => unknown) | undefined;
      if (render) items.forEach(entry => expand(render(() => entry)));
      return;
    }
    expand(node.children);
  };

  const root = BlockingRequests({
    chat,
    delegation: true,
    onNotice: m => notices.push(m),
  });
  expand(root);

  if (!capturedQuestionScope) throw new Error('QuestionCard did not receive scope');
  return { nsh, state, chat, scope: capturedQuestionScope, notices, emitAutoReply: (id: string) => autoReplyListener?.({ requestID: id }) };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  h.cleanups = [];
  h.stops = [];
  h.listeners.clear();
  h.storage.clear();
  h.depth = 0;
  h.setLifecycle('active');
  selected = 'A';
  revision = 0;
  currentForms = [questionForm];
  changeHost('A');

  formReplyHandler = (reqPath, method) => {
    if (reqPath.startsWith('/api/session/s/form/frm_q1/reply?') && method === 'POST') {
      currentForms = [];
      return { ok: true };
    }
    return null;
  };

  h.call.mockReset().mockImplementation(async (name, input) => {
    if (name === 'connection.list') return { connections: entries(), selected, runtimeScope: nativeScope };
    if (name === 'connection.select') {
      changeHost(input.id);
      return { connections: entries(), selected, runtimeScope: nativeScope };
    }
    if (name === 'runtime.stop') return true;
    if (name === 'runtime.stream') {
      if (input.expectedHost && !sameRuntimeScope(input.expectedHost, nativeScope)) throw new Error('stale_runtime_scope');
      return true;
    }
    if (name === 'runtime.request') {
      if (input.method !== 'GET' && !input.expectedHost) throw new Error('scope_required');
      if (input.expectedHost && !sameRuntimeScope(input.expectedHost, nativeScope)) throw new Error('stale_runtime_scope');
      const p = input.path as string;
      const m = input.method as string;
      if (p === '/api/config/settings') return { status: 200, body: { projects: [{ id: 'p', name: 'Fixture', path: '/fixture' }] } };
      if (p === '/api/yuri/session-index') return { status: 200, body: { available: true, directories: [] } };
      if (p === '/api/yuri/scheduled-tasks') return { status: 200, body: { tasks: [] } };
      if (p === '/api/yuri/assistants/snapshot') return { status: 200, body: { assistants: [] } };
      if (p === '/api/debug/location') return { status: 200, body: [] };
      if (p === '/api/session/active') return { status: 200, body: {} };
      if (p === '/api/session/s?directory=%2Ffixture') return { status: 200, body: { id: 's' } };
      if (p.startsWith('/api/session/s/message?')) return { status: 200, body: { data: [], cursor: { next: null } } };
      if (p.startsWith('/api/session/s/inbox?') || p === '/api/permission/request?directory=%2Ffixture') return { status: 200, body: [] };
      if (p === '/api/session/s/form?directory=%2Ffixture' && m === 'GET') return { status: 200, body: currentForms };
      if (p === '/api/session/s/form/frm_q1?directory=%2Ffixture' && m === 'GET') return { status: 200, body: questionForm };
      const custom = await formReplyHandler(p, m, input.body ?? {});
      if (custom !== null) return { status: 200, body: custom };
      throw new Error(`unknown_runtime_request:${m}:${p}`);
    }
    throw new Error(`unknown_native_call:${name}`);
  });
});

afterEach(() => {
  h.stops.forEach(stop => stop());
  h.cleanups.forEach(fn => fn());
  vi.useRealTimers();
});

describe('BlockingRequests background/foreground recovery', () => {
  it('re-enables question actions, reacts without remount, submits with the resumed lease, and delivers auto-reply notices after same-Host foreground', async () => {
    const { nsh, state, chat, scope, notices, emitAutoReply } = await mountBlocking();
    const observedDisabled: boolean[] = [];
    nsh.effect(() => {
      observedDisabled.push(scope.disabled());
    });

    expect(scope.disabled()).toBe(false);
    expect(state.epoch()).toBe(1);

    background();
    await ticks();
    expect(scope.disabled()).toBe(true);

    foreground();
    await ticks();

    expect(state.epoch()).toBe(2);
    expect(scope.disabled()).toBe(false);
    expect(observedDisabled.at(-1)).toBe(false);

    emitAutoReply('frm_q1');
    expect(notices).toEqual([{ kind: 'success', title: 'chat.questionDelegate.success' }]);

    const failures: string[] = [];
    await scope.perform(
      () => chat.replyQuestion('frm_q1', [['按方案 A 完整落地']]),
      message => failures.push(message),
    );
    await ticks();

    expect(failures).toEqual([]);
    expect(chat.forms()).toEqual([]);
  });

  it('does not stay locked or surface stale errors if a submission was in flight across background/foreground', async () => {
    const { chat, scope } = await mountBlocking();
    const firstReply = deferred<unknown>();
    let replyCalls = 0;
    formReplyHandler = (reqPath, method) => {
      if (reqPath.startsWith('/api/session/s/form/frm_q1/reply?') && method === 'POST') {
        replyCalls++;
        if (replyCalls === 1) return firstReply.promise;
        currentForms = [];
        return { ok: true };
      }
      return null;
    };

    const staleFailures: string[] = [];
    const firstAttempt = scope.perform(
      () => chat.replyQuestion('frm_q1', [['按方案 A 完整落地']]),
      message => staleFailures.push(message),
    );
    await ticks();
    expect(scope.disabled()).toBe(true);

    background();
    await ticks();
    foreground();
    await ticks();

    // Resumed foreground must unlock even if the pre-suspend request has not rejected yet.
    expect(scope.disabled()).toBe(false);

    const freshFailures: string[] = [];
    await scope.perform(
      () => chat.replyQuestion('frm_q1', [['保留现版底部']]),
      message => freshFailures.push(message),
    );
    await ticks();

    firstReply.reject(new Error('stale network failure'));
    await firstAttempt;

    expect(staleFailures).toEqual([]);
    expect(freshFailures).toEqual([]);
    expect(chat.forms()).toEqual([]);
  });

  it('stays permanently disabled after an actual Host switch (including A -> B -> A)', async () => {
    const { state, scope } = await mountBlocking();
    expect(scope.disabled()).toBe(false);

    await state.switchConnection('B');
    await ticks();
    expect(scope.disabled()).toBe(true);

    await state.switchConnection('A');
    await ticks();
    expect(scope.disabled()).toBe(true);
  });
});
