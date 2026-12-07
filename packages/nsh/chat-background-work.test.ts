import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { emptySessionWork } from './session-work';
import { messageFrom, type ChatTarget, type Message } from './model';
import { nativeBodyRows } from './transcript-body-model';
import type { PageOperation } from './page-operations';

const harness = vi.hoisted(() => {
  type Subscriber = () => void;
  let currentEffect: Subscriber | null = null;
  let cleanups: Array<() => void> = [];
  let life = 'active';
  const createSignal = <T,>(initial: T) => {
    let value = initial;
    const subs = new Set<Subscriber>();
    const read = () => { if (currentEffect) subs.add(currentEffect); return value; };
    const set = (next: T | ((prev: T) => T)) => {
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(value) : next;
      if (Object.is(resolved, value)) return;
      value = resolved;
      for (const fn of [...subs]) fn();
    };
    return Object.assign(read, { set });
  };
  const effect = (fn: () => void | (() => void)) => {
    let teardown: void | (() => void);
    const run = () => {
      if (typeof teardown === 'function') teardown();
      const prev = currentEffect;
      currentEffect = run;
      try { teardown = fn(); } finally { currentEffect = prev; }
    };
    run();
    cleanups.push(() => { if (typeof teardown === 'function') teardown(); });
  };
  const computed = <T,>(fn: () => T) => fn;
  const untracked = <T,>(fn: () => T) => {
    const prev = currentEffect;
    currentEffect = null;
    try { return fn(); } finally { currentEffect = prev; }
  };
  const emptyWork = { authoritative: false, executing: new Set<string>(), running: new Set<string>(), executionStartedAt: new Map<string, number>(), runStartedAt: new Map<string, number>(), identities: new Map(), shells: [] };
  const sessionWork = createSignal(emptyWork);
  const reset = () => {
    for (const fn of cleanups.splice(0)) fn();
    life = 'active';
    sessionWork.set(emptyWork);
  };
  return {
    createSignal,
    effect,
    computed,
    untracked,
    cleanup: (fn: () => void) => { cleanups.push(fn); },
    lifecycle: () => life,
    setLifecycle: (v: string) => { life = v; },
    sessionWork,
    reset,
  };
});

vi.mock('nsh', () => ({
  cleanup: harness.cleanup,
  colorScheme: () => 'dark',
  computed: harness.computed,
  effect: harness.effect,
  lifecycle: harness.lifecycle,
  safeArea: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  Scroll: 'Scroll',
  signal: harness.createSignal,
  Text: 'Text',
  token: (k: string) => k,
  untracked: harness.untracked,
  View: 'View',
  windowSize: () => ({ width: 390, height: 844 }),
}));
vi.mock('nsh/base', () => ({ Button: 'Button' }));
vi.mock('./chat-identity', () => ({ NativeAgentAvatar: 'NativeAgentAvatar' }));
vi.mock('./Icon', () => ({ Icon: 'Icon' }));
vi.mock('./i18n', () => ({ t: (k: string, params?: Record<string, unknown>) => params?.count !== undefined ? `${k}:${params.count}` : k }));
vi.mock('./native-sheet', () => ({ NativeSheet: 'NativeSheet' }));
vi.mock('./confirm-dialog', () => ({ showNativeConfirm: () => Promise.resolve(false) }));
vi.mock('./state', () => ({ sessionWork: harness.sessionWork }));

const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };

const target: ChatTarget = { kind: 'session', id: 'ses_parent', title: 'Main', directory: '/repo' };

function makeOp(request: (path: string) => Promise<unknown>): PageOperation {
  return {
    generation: 1,
    scope: { hostID: 'host', lease: 'lease' },
    current: () => true,
    request: request as PageOperation['request'],
  };
}

beforeEach(() => { harness.reset(); });
afterEach(() => { harness.reset(); vi.useRealTimers(); });

test('historical running subagent remains visible after a new turn and shares one 10s SWR child query across capsule, info sheet, and footer', async () => {
  vi.useFakeTimers();
  const { createChatBackgroundWork } = await import('./chat-background-work-model');

  let childListCalls = 0;
  let failChildren = false;
  const op = makeOp(async path => {
    if (path.startsWith('/api/session?')) {
      childListCalls++;
      if (failChildren) throw new Error('offline');
      return { data: [{ id: 'ses_old_child', parentID: 'ses_parent', title: 'Older background agent', location: { directory: '/repo' } }] };
    }
    return { data: [] };
  });

  // Only the new turn is in the loaded page (older turn that spawned ses_old_child has paged out).
  const messages = harness.createSignal<readonly Message[]>([
    messageFrom({ id: 'u2', type: 'user', content: [{ type: 'text', text: 'New follow-up question' }] })!,
    messageFrom({ id: 'a2', type: 'assistant', finish: 'stop', content: [{ type: 'text', text: 'New reply without any subagent tool' }] })!,
  ]);
  const rows = () => nativeBodyRows(messages());

  // ses_old_child is still running in the background; identities might not yet carry it.
  harness.sessionWork.set({
    ...emptySessionWork,
    authoritative: true,
    executing: new Set(['ses_old_child']),
    running: new Set(['ses_old_child', 'ses_parent']),
  });

  const work = createChatBackgroundWork({
    target,
    current: () => true,
    operation: () => op,
    messages,
    historyReady: () => true,
    busy: () => false,
  });
  await flush();

  // One SWR fetch discovered ses_old_child even though its originating message is paged out.
  expect(childListCalls).toBe(1);
  expect(work.workingSubagents().map(a => ({ id: a.sessionID, label: a.label }))).toEqual([
    { id: 'ses_old_child', label: 'Older background agent' },
  ]);
  expect(work.allSubagents().map(a => ({ id: a.sessionID, phase: a.phase }))).toEqual([
    { id: 'ses_old_child', phase: 'working' },
  ]);
  expect(work.workingCount()).toBe(1);

  // Capsule receives the same background agent after appear settle.
  await vi.advanceTimersByTimeAsync(700);
  expect(work.settledAgents().map(a => a.sessionID)).toEqual(['ses_old_child']);

  // The latest turn's footer shows the session's active background count even though it didn't spawn it.
  const latestRow = rows().at(-1)!;
  expect(latestRow.isLastTurn).toBe(true);
  expect(work.countForRow(latestRow)).toBe(1);

  // Opening title sheet & capsule sheet within 10s reuses the same SWR cache with 0 extra requests.
  await work.refreshChildren();
  await work.refreshChildren();
  expect(childListCalls).toBe(1);

  // After 10s staleTime, a failed refresh retains the last confirmed child list without erroring.
  vi.advanceTimersByTime(11_000);
  failChildren = true;
  await work.refreshChildren();
  expect(childListCalls).toBe(2);
  expect(work.childrenState()).toBe('ready');
  expect(work.workingSubagents().map(a => a.sessionID)).toEqual(['ses_old_child']);

  // Once the background child finishes, footer, info sheet working state, and capsule clear together.
  harness.sessionWork.set({ ...emptySessionWork, authoritative: true });
  await flush();
  expect(work.workingCount()).toBe(0);
  expect(work.countForRow(latestRow)).toBe(0);
  expect(work.allSubagents().map(a => ({ id: a.sessionID, phase: a.phase }))).toEqual([
    { id: 'ses_old_child', phase: 'done' },
  ]);
  await vi.advanceTimersByTimeAsync(1600);
  expect(work.settledAgents()).toEqual([]);
});

test('older owning turns keep scoped counts, unrelated older turns stay zero, latest turn reflects total, and nested descendants stay running', async () => {
  const { createChatBackgroundWork } = await import('./chat-background-work-model');
  const op = makeOp(async () => ({ data: [] }));

  const messages = harness.createSignal<readonly Message[]>([
    messageFrom({ id: 'u1', type: 'user', content: [{ type: 'text', text: 'Turn 1' }] })!,
    messageFrom({
      id: 'a1', type: 'assistant', finish: 'stop', content: [
        { type: 'tool', id: 'task-1', name: 'subagent', state: { status: 'completed', input: { description: 'Nested worker', subagent_type: 'explore' }, metadata: { sessionID: 'ses_child_1' } } },
        // Orphaned historical running task without sessionID must not hide active children.
        { type: 'tool', id: 'task-orphan', name: 'task', state: { status: 'running', input: { description: 'Stuck historical' } } },
        { type: 'text', text: 'Reply 1' },
      ],
    })!,
    messageFrom({ id: 'u2', type: 'user', content: [{ type: 'text', text: 'Turn 2' }] })!,
    messageFrom({ id: 'a2', type: 'assistant', finish: 'stop', content: [{ type: 'text', text: 'Unrelated reply 2' }] })!,
    messageFrom({ id: 'u3', type: 'user', content: [{ type: 'text', text: 'Turn 3' }] })!,
    messageFrom({
      id: 'a3', type: 'assistant', finish: 'stop', content: [
        { type: 'tool', id: 'task-fg', name: 'task', state: { status: 'running', input: { description: 'Foreground blocking' }, metadata: { sessionID: 'ses_fg' } } },
        { type: 'tool', id: 'shell-fg', name: 'shell', state: { status: 'running', input: { command: 'fg' }, metadata: { shellID: 'sh_fg' } } },
        { type: 'text', text: 'Latest reply 3' },
      ],
    })!,
  ]);

  // ses_child_1 itself is idle, but its descendant keeps it in `running`.
  // sh_bg is detached and running; ses_fg and sh_fg are foreground blocking and must be excluded.
  harness.sessionWork.set({
    ...emptySessionWork,
    authoritative: true,
    executing: new Set(['ses_grandchild', 'ses_fg']),
    running: new Set(['ses_grandchild', 'ses_child_1', 'ses_fg', 'ses_parent']),
    identities: new Map([
      ['ses_child_1', { id: 'ses_child_1', title: 'Nested worker', directory: '/repo', parentID: 'ses_parent' }],
      ['ses_grandchild', { id: 'ses_grandchild', title: 'Grandchild', directory: '/repo', parentID: 'ses_child_1' }],
      ['ses_fg', { id: 'ses_fg', title: 'Foreground blocking', directory: '/repo', parentID: 'ses_parent' }],
    ]),
    shells: [
      { id: 'sh_bg', sessionID: 'ses_parent', directory: '/repo', command: 'cargo test', startedAt: 200 },
      { id: 'sh_fg', sessionID: 'ses_parent', directory: '/repo', command: 'fg', startedAt: 200 },
    ],
  });

  const work = createChatBackgroundWork({
    target,
    current: () => true,
    operation: () => op,
    messages,
    historyReady: () => true,
    busy: () => false,
  });
  await flush();

  expect(work.workingSubagents().map(a => a.sessionID)).toEqual(['ses_child_1']);
  expect(work.shells().map(s => s.id)).toEqual(['sh_bg']);
  expect(work.workingCount()).toBe(2);

  const rows = nativeBodyRows(messages());
  const rowA1 = rows.find(r => r.tail.id === 'a1')!;
  const rowA2 = rows.find(r => r.tail.id === 'a2')!;
  const rowA3 = rows.find(r => r.tail.id === 'a3')!;

  expect(work.countForRow(rowA1)).toBe(1);
  expect(work.countForRow(rowA2)).toBe(0);
  expect(work.countForRow(rowA3)).toBe(2);
});
