import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as model from './model';
import * as deletion from './projects-delete';
import * as attention from './projects-attention';
import * as wideShell from './wide-shell';
import * as blocking from './projects-attention-blocking';
import * as indicator from '../ui/src/mobile/projects/mobileSessionIndicator';
import * as summary from '../ui/src/lib/sessionChangeSummary';
import * as orderGesture from './projects-order-gesture';
import * as orderTouch from './projects-order-touch';
import * as presentation from './projects-presentation';
import * as homeSummary from './projects-summary';
import * as timeCore from '../ui/src/lib/time-format-core';
import * as remoteSummaries from '../ui/src/lib/remote-projects/summaries';
import * as worktreeNames from '../ui/src/lib/worktrees/worktreeNames';
import * as worktreeSourcePreference from '../ui/src/lib/worktrees/worktreeSourceBranchPreference';
import * as branchNameGenerator from '../ui/src/lib/git/branchNameGenerator';
import * as sessionMenuModel from '../ui/src/mobile/sessionMenuModel';
import * as sessionOwnership from '../ui/src/components/session/sidebar/sessionOwnership';
import * as sessionOrder from './session-order';
import * as workspacePaths from '../ui/src/lib/workspacePaths';
import * as sessionWorktreeMetadata from '../ui/src/lib/worktrees/sessionWorktreeMetadata';
import * as archiveProtocol from './settings-protocol';
import * as retentionPolicy from '../ui/src/lib/session-retention-policy';
import * as readSWR from './read-swr';
import * as runtimeScope from './runtime-scope';
import * as sessionCatalog from './session-catalog';
import * as sessionIndexRead from './session-index-read';
import * as sessionSourceDevice from './session-source-device';
import * as sessionTitleActions from './session-title-actions';
import * as textMotionModel from './text-motion-model';
import { emptySessionWork } from './session-work';

const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'projects.tsx'), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2023 } }).outputText;
const signal = <T>(initial: T) => { let value = initial; return Object.assign(() => value, { set(next: T) { value = next; } }); };
let generation: number;
let effects: Array<() => void>;
const advanceGeneration = () => { generation++; effects.forEach(work => work()); };
let handle: (path: string, method?: string, body?: unknown) => unknown;
let request: ReturnType<typeof vi.fn>;
const invalidateSessionHistoryValidation = vi.fn();
let module: typeof import('./projects');
let app: { sessions: ReturnType<typeof signal<model.Session[]>>; projects: ReturnType<typeof signal<model.Project[]>>; connection: ReturnType<typeof signal<{ id: string }>>; online: ReturnType<typeof signal<boolean>> };
let sessionIndexSnapshot: ReturnType<typeof signal<{ seq: number; hostID: string; generation: number; payload: unknown } | null>>;
let dispose: Array<() => void>;
let emit: (payload: unknown) => void;
let attentionStore: ReturnType<typeof attention.createProjectsAttention>;
let work: typeof emptySessionWork;
const row = (id: string, directory = '/repo') => ({ id, title: id, location: { directory }, time: { updated: 10 } });
const deferred = () => { let resolve!: (value: unknown) => void; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
beforeEach(() => {
  vi.useFakeTimers();
  invalidateSessionHistoryValidation.mockClear();
  generation = 1; effects = []; dispose = []; work = emptySessionWork; app = { sessions: signal([]), projects: signal([]), connection: signal({ id: 'fixture-host' }), online: signal(true) };
  sessionIndexSnapshot = signal(null);
  handle = path => path === '/api/session/active' ? {} : path === '/api/session-folders/order' ? { revision: 0, sessionOrderByScope: {}, sessionOrderActivityByScope: {} } : { available: true, pinnedSessionIds: [], directories: [{ directory: '/repo', sessions: [row('head')], hasMore: true }] };
  request = vi.fn(async (...args: [string, string?, unknown?]) => handle(...args));
  attentionStore = attention.createProjectsAttention(); attentionStore.activate(JSON.stringify([generation, app.connection().id]));
  const exports = {};
  const imports: Record<string, unknown> = {
    nsh: { signal, batch: (work: () => unknown) => work(), effect: (work: () => void) => { effects.push(work); work(); }, untracked: (work: () => unknown) => work(), computed: (work: () => unknown) => work, cleanup: (stop: () => void) => dispose.push(stop), host: { on: (_name: string, listener: (payload: unknown) => void) => { emit = listener; return () => {}; } }, lifecycle: () => 'active' },
    // This suite never mounts UI. Isolate only the native presentation leaves;
    // createProjectsController and the page-operation fencing remain production code.
    'nsh/base': {}, 'nsh/mobile': {}, './navigation-page': {}, './navigation-inset': { androidNavigationHeaderTopInset: () => 0 }, './error-notice': {}, './native-sheet': { NativeSheet: () => { throw new Error('Controller tests must not mount a Sheet'); } }, './Icon': {}, './i18n': { t: (key: string) => key }, './model': model,
    './runtime': { request, query: (directory: string) => `directory=${encodeURIComponent(directory)}`, sessionPath: (id: string, suffix: string) => `/api/session/${encodeURIComponent(id)}/${suffix}` },
    './read-swr': readSWR,
    './runtime-scope': runtimeScope,
    './projects-remote-list': {},
     './state': { app: { ...app, runtimeScope: () => null, hostDisplayRevision: () => 0 }, epoch: () => generation, sessionWork: () => work, sessionIndexSnapshot,
       invalidateSessionHistoryValidation,
       captureHostRequest: () => request,
       captureHostOperation: () => { const captured = generation, id = app.connection().id; return { current: () => captured === generation && id === app.connection().id, request: async (path: string, method?: string, body?: unknown) => { if (captured !== generation || id !== app.connection().id) throw new Error('host_operation_stale'); return body !== undefined ? request(path, method, body) : method !== undefined ? request(path, method) : request(path); } }; },
     },
     './projects-order-gesture': orderGesture,
      './projects-order-touch': orderTouch,
       './projects-presentation': presentation,
        './projects-collapsible': { ProjectsCollapsible: () => null, projectChevronStyle: () => ({}) },
        './mobile-press-motion': { mobilePressTransition: () => ({}), mobilePressActiveStyle: () => ({}) },
        './session-list-motion': { createSessionListMotion: () => ({ entries: () => [], recordHeight: () => {}, bindRow: () => () => {}, suppressNext: () => {}, reset: () => {}, exitMode: 'layout' }), SessionListAnimatedRow: () => null },
        './projects-summary': homeSummary,
        './settings-protocol': archiveProtocol,
        '../ui/src/lib/session-retention-policy': retentionPolicy,
      '../ui/src/lib/time-format-core': timeCore,
      '../ui/src/lib/remote-projects/summaries': remoteSummaries,
      '../ui/src/lib/worktrees/worktreeNames': worktreeNames,
      '../ui/src/lib/git/branchNameGenerator': branchNameGenerator,
       '../ui/src/mobile/sessionMenuModel': sessionMenuModel,
       '../ui/src/components/session/sidebar/sessionOwnership': sessionOwnership,
       './session-order': sessionOrder,
       '../ui/src/lib/workspacePaths': workspacePaths,
       '../ui/src/lib/worktrees/sessionWorktreeMetadata': sessionWorktreeMetadata,
       './projects-worktree-fields': {},
       './appearance': {},
        './outer-header': { OuterHeader: () => null, createOuterHeaderCollapse: () => ({ progress: () => 0, onScroll: () => {} }) },
        './outer-header-core': {},
        './projects-task-card': {},
        './projects-task-presentation': {},
        './projects-icon': {},
        './navigation-actions': {},
        './session-catalog': sessionCatalog,
        './session-index-read': sessionIndexRead,
        './session-source-device': sessionSourceDevice,
        './session-title-generation': { createSessionTitleGeneratingSignal: () => () => false },
        './session-title-actions': sessionTitleActions,
        './text-motion': { NativeShimmerText: 'NativeShimmerText' },
        './text-motion-model': textMotionModel,
       './glass-surface': { androidFloatingSurface: () => ({}), androidFlatSurface: () => ({}) },
       './confirm-dialog': { showNativeConfirm: vi.fn(async () => ({ action: 'confirm' })) },
       './native-action-menu': { showNativeActionSheet: vi.fn(async () => ({ action: null })) },
     './projects-delete': deletion, './projects-attention': { ...attention, projectsAttention: attentionStore }, '../ui/src/lib/sessionChangeSummary': summary,
     './projects-attention-blocking': blocking, './projects-attention-indicator': {}, '../ui/src/mobile/projects/mobileSessionIndicator': indicator,
     './desktop-chrome-slot': { DesktopChromeSlot: 'DesktopChromeSlot', hasActiveChromeSlot: () => false },
      './wide-layout': { wideLayout: () => false, paneSize: () => ({ width: 402, height: 874 }) }, './wide-selection': { rowSelected: () => false }, './wide-shell': wideShell,
  };
  const operationExports = {};
  const operationSource = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'page-operations.ts'), 'utf8');
  vm.runInNewContext(ts.transpileModule(operationSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText, { exports: operationExports, require: (id: string) => imports[id] });
  imports['./page-operations'] = operationExports;
  const worktreeFormExports = {};
  const worktreeFormSource = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'projects-worktree-form.ts'), 'utf8');
  imports['../ui/src/lib/worktrees/worktreeSourceBranchPreference'] = worktreeSourcePreference;
  vm.runInNewContext(ts.transpileModule(worktreeFormSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText, { exports: worktreeFormExports, require: (id: string) => imports[id] });
  imports['./projects-worktree-form'] = worktreeFormExports;
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const kitModules: Record<string, unknown> = {};
  const kitRequire = (id: string) => id in kitModules ? kitModules[id] : imports[id.startsWith('../') ? `./${id.slice(3)}` : id];
  for (const name of ['scope', 'store', 'primitives', 'query', 'form', 'index']) {
    const out = {};
    const src = readFileSync(path.join(baseDir, `kit/${name}.ts`), 'utf8');
    vm.runInNewContext(ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText, { exports: out, require: kitRequire, Date, setTimeout, clearTimeout, setInterval, clearInterval, console });
    kitModules[`./${name}`] = out;
  }
  imports['./kit'] = kitModules['./index'];
  vm.runInNewContext(compiled, { exports, require: (id: string) => { if (!(id in imports)) throw new Error(id); return imports[id]; }, Date, setTimeout, clearTimeout, console });
  module = exports as typeof module;
});
afterEach(() => { dispose.forEach(stop => stop()); vi.useRealTimers(); });

describe('native projects authority', () => {
  it('reuses a fresh project snapshot on Tab return and revalidates after a hidden index event', async () => {
    let visible = true;
    const controller = module.createProjectsController(() => visible);
    const countIndexReads = () => request.mock.calls.filter(([path]) => path === '/api/yuri/session-index').length;
    await controller.refresh(false);
    visible = false; effects.forEach(work => work());
    visible = true; effects.forEach(work => work());
    await controller.refresh(false);
    expect(countIndexReads()).toBe(1);
    visible = false; effects.forEach(work => work());
    emit({ key: 'global', data: JSON.stringify({ type: 'yuri:session-index-changed' }) });
    expect(countIndexReads()).toBe(1);
    visible = true; effects.forEach(work => work());
    await controller.refresh(false);
    expect(countIndexReads()).toBe(2);
  });

  it('deduplicates project branch lookups and preserves confirmed state across failures and retired reads', async () => {
    const controller = module.createProjectsController(() => true, true);
    const status = '/api/git/status?directory=%2Frepo&mode=light';
    const first = deferred();
    handle = () => first.promise;
    const reads = [controller.loadTaskProjectGit('/repo'), controller.loadTaskProjectGit('/repo/')];
    expect(request.mock.calls).toEqual([[status]]);
    first.resolve({ current: 'main' });
    await Promise.all(reads);
    expect(controller.taskProjectGit('/repo')).toEqual({ isGitRepository: true, branch: 'main' });
    handle = () => { throw new Error('offline'); };
    await controller.loadTaskProjectGit('/repo');
    expect(controller.taskProjectGit('/repo')?.branch).toBe('main');
    handle = () => ({ isGitRepository: false, branch: null });
    await controller.loadTaskProjectGit('/plain');
    expect(controller.taskProjectGit('/plain')).toEqual({ isGitRepository: false, branch: null });
    const retired = deferred();
    handle = () => retired.promise;
    const reading = controller.loadTaskProjectGit('/repo');
    advanceGeneration();
    retired.resolve({ current: 'retired-branch' });
    await reading;
    expect(controller.taskProjectGit('/repo')?.branch).toBe('main');
  });

  it('shows an external checkout from the session index before opening the session', async () => {
    const controller = module.createProjectsController(() => true, true);
    const normal = handle;
    const directory = '/linked/code/subdir';
    const session = row('external', directory);
    let branch: string | null = 'fix/actual-branch';
    handle = path => path === '/api/yuri/session-index' ? { available: true, directories: [{
      directory, sessions: [session], checkout: { path: '/linked/code', linked: true, branch },
    }] } : normal(path);
    await controller.refresh();
    const external = controller.sessions().find(value => value.id === 'external')!;
    expect(controller.branchLabel(external)).toBe('fix/actual-branch · code');
    branch = null;
    await controller.refresh();
    expect(controller.checkoutFor(directory)?.branch).toBeNull();
    expect(controller.branchLabel(external)).toBe('code');
    expect(request.mock.calls.some(([path]) => path.startsWith('/api/git/'))).toBe(false);
  });

  it('preserves task membership on a pending directory while adopting another directory and then an authoritative empty head', async () => {
    const controller = module.createProjectsController(() => true, true);
    const normal = handle;
    const task = { ...row('task'), time: { updated: 10, settled: 20 } };
    let snapshot: unknown = { available: true, directories: [{ directory: '/repo', sessions: [task] }] };
    handle = path => path === '/api/yuri/session-index' ? snapshot : normal(path);
    await controller.refresh();
    expect(controller.buckets()['/repo']?.indexed?.get('task')).toBe(20);
    expect(controller.indexReady()).toBe(true);
    snapshot = { available: true, sync: { active: true, pendingDirectories: ['/repo'], completedDirectories: ['/other'] }, directories: [
      { directory: '/repo', sessions: [] },
      { directory: '/other', sessions: [row('available', '/other')] },
    ] };
    await controller.refresh();
    expect(controller.buckets()['/repo']?.indexed?.get('task')).toBe(20);
    expect(controller.buckets()['/other']?.indexed?.has('available')).toBe(true);
    expect(controller.indexReady()).toBe(false);
    snapshot = { available: true, directories: [{ directory: '/repo', sessions: [] }] };
    await controller.refresh();
    expect(controller.buckets()['/repo']?.indexed?.size).toBe(0);
    expect(controller.buckets()['/other']?.indexed?.size).toBe(0);
    expect(controller.byDirectory().get('/other')?.map(row => row.id)).toEqual(['available']);
    expect(controller.indexReady()).toBe(true);
  });
  it.each([
    ['pending', { active: true, pendingDirectories: ['/repo'] }],
    ['failed', { failedDirectories: ['/repo'] }],
  ])('adopts a generated title on a %s directory while preserving task membership', async (_, sync) => {
    const controller = module.createProjectsController(() => true, true);
    const normal = handle;
    const task = { ...row('task'), title: '', time: { updated: 10, settled: 20 } };
    let snapshot: unknown = { available: true, directories: [{ directory: '/repo', sessions: [task, row('kept')] }] };
    handle = path => path === '/api/yuri/session-index' ? snapshot : normal(path);
    await controller.refresh();
    snapshot = { available: true, sync, directories: [{ directory: '/repo', sessions: [
      { ...task, title: 'Generated', time: { updated: 30 } }, row('unlisted'),
    ] }] };
    await controller.refresh();
    expect(controller.sessions().find(value => value.id === 'task')?.title).toBe('Generated');
    expect(controller.byDirectory().get('/repo')?.map(value => value.id).sort()).toEqual(['kept', 'task']);
    expect(controller.buckets()['/repo']?.indexed?.get('task')).toBe(20);
  });
  it('adopts new sessions on healthy directories when an unrelated directory is partial', async () => {
    const controller = module.createProjectsController(() => true, true);
    const normal = handle;
    const sync = { active: false, completed: 1, total: 1, completedDirectories: ['/synced'], pendingDirectories: [], failedDirectories: [] };
    let snapshot: unknown = {
      available: true,
      partial: true,
      sync,
      directories: [
        { directory: '/repo', partial: false, sessions: [row('old', '/repo')] },
        { directory: '/broken', partial: true, sessions: [row('keep-broken', '/broken')] },
      ],
    };
    handle = path => path === '/api/yuri/session-index' ? snapshot : normal(path);
    await controller.refresh();
    expect(controller.buckets()['/repo']?.indexed?.has('old')).toBe(true);
    expect(controller.buckets()['/broken']?.indexed).toBeUndefined();

    snapshot = {
      available: true,
      partial: true,
      sync,
      directories: [
        { directory: '/repo', partial: false, sessions: [row('forked', '/repo'), row('old', '/repo')] },
        { directory: '/broken', partial: true, sessions: [row('unlisted-broken', '/broken')] },
      ],
    };
    await controller.refresh();
    expect(controller.byDirectory().get('/repo')?.map(value => value.id).sort()).toEqual(['forked', 'old']);
    expect(controller.buckets()['/repo']?.indexed?.has('forked')).toBe(true);
    expect(controller.byDirectory().get('/broken')?.map(value => value.id)).toEqual(['keep-broken']);
  });
  it('retains indexed execution time when a directory page replaces the display row', async () => {
    const controller = module.createProjectsController(() => true, true);
    const task = row('task');
    const normal = handle;
    let indexRow = { ...task, metadata: { yuri: { sessionStatus: { type: 'busy', changedAt: 20 } } } };
    handle = path => {
      if (path === '/api/yuri/session-index') return { available: true, directories: [{ directory: '/repo', sessions: [indexRow] }] };
      if (path.startsWith('/api/session?')) return { data: [task], cursor: { next: null } };
      return normal(path);
    };
    await controller.refresh();
    await controller.loadDirectory('/repo', true);
    expect(controller.sessions()[0]?.metadata).toBeUndefined();
    expect(controller.buckets()['/repo']?.indexedRunStarts?.get('task')).toBe(20);
    indexRow = { ...indexRow, metadata: { yuri: { sessionStatus: { type: 'idle', changedAt: 30 } } } };
    await controller.refresh();
    expect(controller.buckets()['/repo']?.indexedRunStarts?.has('task')).toBe(false);
  });

  it('retains an explicitly loaded twelve-row window through a five-row head refresh, but complete authority removes its old tail', async () => {
    const controller = module.createProjectsController();
    const wire = Array.from({ length: 12 }, (_, i) => ({ ...row(`window-${i}`), time: { updated: 100 - i } }));
    const sessions = wire.map(value => module.projectsSessionPage({ data: [value], cursor: {} }).sessions[0]!);
    controller.buckets.set({ '/repo': { sessions, cursor: null, loaded: true, hasMore: false } });
    let more = true;
    const normal = handle;
    handle = path => path === '/api/yuri/session-index' ? { available: true, directories: [{ directory: '/repo', sessions: wire.slice(0, 5), hasMore: more }] } : normal(path);
    await controller.refresh();
    expect(controller.sessions().map(row => row.id)).toEqual(sessions.map(row => row.id));
    expect(controller.buckets()['/repo']?.hasMore).toBe(false);
    more = false; await controller.refresh();
    expect(controller.sessions().map(row => row.id)).toEqual(sessions.slice(0, 5).map(row => row.id));
  });
  it('retains directory display limits independently of row mounts and never reads a complete index just to reveal cached rows', async () => {
    const controller = module.createProjectsController();
    controller.buckets.set({ '/repo': { sessions: Array.from({ length: 5 }, (_, i) => module.projectsSessionPage({ data: [row(`s${i}`)], cursor: {} }).sessions[0]!), loaded: false, cursor: null, hasMore: false } });
    const before = request.mock.calls.length;
    expect(controller.visibleCount('/repo')).toBe(3);
    controller.showMore('/repo');
    expect(controller.visibleCount('/repo')).toBe(10);
    expect(controller.visibleCount('/other')).toBe(3);
    for (let i = 0; i < 50; i++) expect(controller.visibleCount('/repo')).toBe(10);
    expect(request.mock.calls.length).toBe(before);
    controller.showFewer('/repo'); expect(controller.visibleCount('/repo')).toBe(3);
    expect(module.createProjectsController().visibleCount('/repo')).toBe(3);
  });
  it('keeps expanded limits and prior rows through paging failure; retired owners cannot change them', async () => {
    const controller = module.createProjectsController(); await controller.refresh();
    handle = () => { throw new Error('synthetic page unavailable'); };
    controller.showMore('/repo'); await Promise.resolve(); await Promise.resolve();
    expect(controller.visibleCount('/repo')).toBe(10);
    expect(controller.sessions().map(row => row.id)).toEqual(['head']);
    app.connection.set({ id: 'another-host' }); advanceGeneration(); controller.showMore('/repo'); controller.showFewer('/repo');
    expect(controller.visibleCount('/repo')).toBe(10);
  });
  it('reuses persisted session-index nextCursor on first loadDirectory and auto-advances once when index cursor is absent', async () => {
    const controller = module.createProjectsController();
    const base = handle;
    handle = path => path === '/api/yuri/session-index'
      ? { available: true, pinnedSessionIds: [], directories: [{ directory: '/repo', sessions: [row('head')], hasMore: true, nextCursor: 'cur_page_2' }] }
      : path.startsWith('/api/session?')
        ? { data: [row('older-from-page-2')], cursor: {} }
        : base(path);
    await controller.refresh();
    expect(controller.buckets()['/repo']?.cursor).toBe('cur_page_2');
    await controller.loadDirectory('/repo');
    const sessionCalls = request.mock.calls.map(([p]) => String(p)).filter(p => p.startsWith('/api/session?'));
    expect(sessionCalls).toEqual(['/api/session?directory=%2Frepo&parentID=null&limit=20&order=desc&cursor=cur_page_2']);
    expect(controller.sessions().map(r => r.id)).toEqual(['head', 'older-from-page-2']);

    // Without nextCursor, first loadDirectory that repeats known rows follows one page automatically.
    const fallback = module.createProjectsController();
    request.mockClear();
    handle = path => path === '/api/yuri/session-index'
      ? { available: true, pinnedSessionIds: [], directories: [{ directory: '/repo', sessions: [row('head')], hasMore: true, nextCursor: null }] }
      : path.startsWith('/api/session?') && !path.includes('cursor=')
        ? { data: [row('head')], cursor: { next: 'cur_auto_2' } }
        : path.startsWith('/api/session?') && path.includes('cursor=cur_auto_2')
          ? { data: [row('auto-older')], cursor: {} }
          : base(path);
    await fallback.refresh();
    await fallback.loadDirectory('/repo');
    expect(fallback.sessions().map(r => r.id)).toEqual(['head', 'auto-older']);
  });
  it('enumerates the complete subtree, masks every surface without DELETE, and restores after snapshot eviction on Undo', async () => {
    vi.useFakeTimers();
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    const child = { ...row('child'), parentID: 'head' }, grandchild = { ...row('grandchild', '/other'), parentID: 'child' };
    handle = path => path.includes('parentID=head') && !path.includes('cursor=') ? { data: [], cursor: { next: 'opaque+=' } } : { data: path.includes('parentID=head') ? [child] : path.includes('parentID=child') ? [grandchild] : [], cursor: {} };
    await controller.mutate(root, 'delete');
    expect(controller.deleteBatches()[0]?.rows.map(row => row.id)).toEqual(['head', 'child', 'grandchild']);
    expect(controller.sessions()).toEqual([]); expect(controller.byDirectory().get('/repo')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(9999);
    expect(request.mock.calls.some(([, method]) => method === 'DELETE')).toBe(false);
    controller.buckets.set({}); app.sessions.set([]);
    expect(controller.undoDelete(controller.deleteBatches()[0]!.id)).toBe(true);
    expect(controller.sessions().map(row => row.id)).toEqual(['head']);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(request.mock.calls.some(([, method]) => method === 'DELETE')).toBe(false);
  });
  it('makes no mutation or hidden row after incomplete subtree enumeration', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    handle = path => { if (path.includes('parentID=head')) return { data: [{ ...row('child'), parentID: 'head' }], cursor: {} }; throw new Error('incomplete tree'); };
    await controller.mutate(root, 'delete');
    expect(controller.deleteBatches()).toEqual([]); expect(controller.sessions().map(row => row.id)).toEqual(['head']);
    expect(request.mock.calls.some(([, method]) => method === 'DELETE')).toBe(false);
  });
  it('commits at ten seconds children-first and keeps failed descendants plus ancestors for explicit retry', async () => {
    vi.useFakeTimers();
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    let failed = true;
    handle = (path, method) => {
      if (method === 'DELETE') { if (path.includes('/bad?') && failed) throw new Error('retry child'); return true; }
      return { data: path.includes('parentID=head') ? [{ ...row('bad'), parentID: 'head' }, { ...row('good'), parentID: 'head' }] : [], cursor: {} };
    };
    await controller.mutate(root, 'delete'); await vi.advanceTimersByTimeAsync(10_000);
    expect(request.mock.calls.filter(([, method]) => method === 'DELETE').map(([path]) => path)).toEqual(['/api/session/bad?directory=%2Frepo', '/api/session/good?directory=%2Frepo']);
    expect(controller.deleteBatches()[0]).toMatchObject({ phase: 'failed', error: 'retry child' });
    expect(controller.deleteBatches()[0]?.rows.map(row => row.id)).toEqual(['head', 'bad']);
    expect(controller.sessions().map(row => row.id)).toEqual(['head']);
    failed = false; const before = request.mock.calls.length; await controller.retryDelete(controller.deleteBatches()[0]!.id);
    expect(request.mock.calls.slice(before).map(([path]) => path)).toEqual(['/api/session/bad?directory=%2Frepo', '/api/session/head?directory=%2Frepo']);
    expect(controller.sessions()).toEqual([]); expect(controller.deleteBatches()).toEqual([]);
  });
  it('does not turn an unconfirmed DELETE response into success and retries only after an explicit request', async () => {
    vi.useFakeTimers();
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    handle = (_path, method) => method === 'DELETE' ? false : { data: [], cursor: {} };
    await controller.mutate(root, 'delete'); await vi.advanceTimersByTimeAsync(10_000);
    expect(controller.deleteBatches()[0]?.phase).toBe('failed'); expect(controller.sessions()).toHaveLength(1);
    const count = request.mock.calls.length; await vi.advanceTimersByTimeAsync(100_000); expect(request.mock.calls.length).toBe(count);
    handle = () => { throw Object.assign(new Error('already gone'), { status: 404 }); };
    await controller.retryDelete(controller.deleteBatches()[0]!.id); expect(controller.sessions()).toEqual([]);
  });
  it('keeps the undo journal across page disposal, but never sends a deferred DELETE to a switched Host', async () => {
    vi.useFakeTimers();
    let controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    handle = () => ({ data: [], cursor: {} }); await controller.mutate(root, 'delete'); controller.dispose();
    controller = module.createProjectsController(); expect(controller.deleteBatches()).toHaveLength(1);
    advanceGeneration(); await vi.advanceTimersByTimeAsync(10_000);
    expect(request.mock.calls.some(([, method]) => method === 'DELETE')).toBe(false);
  });
  it('commits a confirmed deferred delete after its owning page has unmounted on the same Host', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    handle = (_path, method) => method === 'DELETE' ? true : { data: [], cursor: {} };
    await controller.mutate(root, 'delete'); controller.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(request.mock.calls.filter(([, method]) => method === 'DELETE')).toEqual([['/api/session/head?directory=%2Frepo', 'DELETE']]);
    const remounted = module.createProjectsController(); expect(remounted.deleteBatches()).toEqual([]); expect(remounted.sessions()).toEqual([]);
  });
  it('Undo preserves newer title, pins and manual order rather than restoring an old whole-list snapshot', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    controller.pins.set(['head']);
    handle = () => ({ data: [], cursor: {} }); await controller.mutate(root, 'delete');
    const batch = controller.deleteBatches()[0]!;
    controller.buckets.set({ '/repo': { sessions: [{ ...root, title: 'New authority title', updated: 200 }], cursor: null, loaded: true, hasMore: false } });
    controller.order.set({ revision: 4, sessionOrderByScope: { '/repo': ['other', 'head'] }, sessionOrderActivityByScope: { '/repo': { head: 200 } } });
    controller.undoDelete(batch.id);
    expect(controller.sessions()[0]?.title).toBe('New authority title'); expect(controller.pins()).toEqual(['head']); expect(controller.order()?.revision).toBe(4);
    expect(request.mock.calls.some(([, method]) => method === 'DELETE')).toBe(false);
  });
  it('projects authoritative created/changes, ranks pinned by recent activity, and keeps pinned first in project scopes', () => {
    const page = module.projectsSessionPage({ data: [{ ...row('older'), time: { created: 1, updated: 100 }, summary: { additions: 5, deletions: 3 } }, { ...row('newer'), time: { created: 2, updated: 10 } }], cursor: {} });
    expect(page.sessions[0]?.changes).toBe('+5 −3');
    expect(module.orderedProjectSessions(page.sessions, '__pinned__', null, ['older', 'newer']).map(row => row.id)).toEqual(['older', 'newer']);
    const projectOrder = { revision: 1, sessionOrderByScope: { '/repo': ['newer', 'older'] }, sessionOrderActivityByScope: { '/repo': { newer: 10, older: 100 } } };
    expect(module.orderedProjectSessions(page.sessions, '/repo', projectOrder, ['older']).map(row => row.id)).toEqual(['older', 'newer']);
  });
  it('never ingests attention from a Projects listener, consumes the sole root source, and preserves repeated running membership', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const initialReads = request.mock.calls.length;
    const dispatch = (type: string, id: string, sessionID = 'head') => emit({ key: 'global', data: JSON.stringify({ payload: { type, id, data: { sessionID } } }) });
    dispatch('session.execution.started', 'run'); const running = controller.running();
    for (let i = 0; i < 50; i++) dispatch('session.step.started', `step-${i}`);
    expect(controller.running()).toBe(running);
    for (let i = 0; i < 50; i++) dispatch('session.text.delta', `delta-${i}`);
    expect(request.mock.calls.length).toBe(initialReads); expect(controller.attention().unseenBySession).toEqual({});
    dispatch('session.execution.succeeded', 'done'); dispatch('session.idle', 'legacy-idle');
    expect(controller.attention().unseenBySession).toEqual({});
    const rootSource = attention.createProjectsAttentionSource({ attention: attentionStore, sessions: () => controller.sessions() });
    rootSource.accept(JSON.stringify([generation, app.connection().id]), { key: 'global', type: 'session.execution.succeeded', body: { sessionID: 'head' }, directory: '/repo' });
    expect(controller.running()).toEqual([]); expect(controller.attention().unseenBySession).toEqual({ head: 1 });
    controller.markViewed('head'); expect(controller.attention().unseenBySession).toEqual({});
    dispatch('session.execution.succeeded', 'unknown-done', 'unknown-child');
    expect(controller.attention().unseenBySession).toEqual({}); expect(request.mock.calls.length).toBe(initialReads);
  });
  it('falls back to the last authoritative run membership, not the launch snapshot, when session work loses authority', async () => {
    const publish = (next: Partial<typeof emptySessionWork>) => { work = { ...emptySessionWork, ...next }; effects.forEach(run => run()); };
    handle = path => path === '/api/session/active' ? { head: { type: 'running' } } : path === '/api/session-folders/order' ? { revision: 0, sessionOrderByScope: {}, sessionOrderActivityByScope: {} } : { available: true, pinnedSessionIds: [], directories: [{ directory: '/repo', sessions: [row('head')], hasMore: true }] };
    // Launch: the page reads active membership before the live stream makes session work authoritative.
    const controller = module.createProjectsController(); await controller.refresh();
    expect(controller.running()).toEqual(['head']);
    publish({ authoritative: true, executing: new Set(['head']), running: new Set(['head']) });
    // The run finishes while authoritative; the page's event listener defers to session work.
    publish({ authoritative: true });
    emit({ key: 'global', data: JSON.stringify({ type: 'yuri:session-work', properties: { type: 'session.execution.succeeded', properties: { sessionID: 'head' } } }) });
    expect(controller.running()).toEqual([]);
    // Foreground resume or reconnect drops authority until the stream is ready again.
    publish({});
    expect(controller.running()).toEqual([]);
  });
  it('a retained Projects page follows unread after foreground authority is renewed', () => {
    const controller = module.createProjectsController();
    advanceGeneration();
    const key = JSON.stringify([generation, app.connection().id]);
    attentionStore.activate(key);
    attentionStore.markSessionUnread(key, 'head');
    expect(controller.attention().unseenBySession).toEqual({ head: 1 });
    controller.markViewed('head');
    expect(attentionStore.snapshot(key).unseenBySession).toEqual({});
  });
  it('keeps newest-20 summary incomplete and pages with the upstream opaque cursor', async () => {
    const controller = module.createProjectsController(); await controller.refresh();
    expect(controller.buckets()['/repo']?.loaded).toBe(false);
    handle = path => ({ data: [row(path.includes('cursor=') ? 'older' : 'page')], cursor: { next: path.includes('cursor=') ? null : 'opaque+/=' } });
    await controller.loadDirectory('/repo'); await controller.loadDirectory('/repo');
    expect(request.mock.calls.at(-1)?.[0]).toContain('cursor=opaque%2B%2F%3D');
    expect(controller.sessions().map(item => item.id)).toContain('older');
    expect(controller.buckets()['/repo']?.hasMore).toBe(false);
  });
  it('does not mistake filtered empty pages for exhaustion', async () => {
    const controller = module.createProjectsController();
    handle = () => ({ data: [{ ...row('child'), parentID: 'parent' }], cursor: { next: 'next' } });
    await controller.loadDirectory('/repo');
    expect(controller.sessions()).toHaveLength(0);
    expect(controller.buckets()['/repo']?.hasMore).toBe(true);
  });
  it('retains valid snapshots and worktrees after failures', async () => {
    const controller = module.createProjectsController(); await controller.refresh();
    handle = () => [{ path: '/tree', branch: 'feature', name: 'tree' }];
    await controller.loadWorktrees({ id: 'p', name: 'Repo', path: '/repo' });
    handle = () => { throw new Error('offline'); };
    await controller.refresh(); await controller.loadDirectory('/repo'); await controller.loadWorktrees({ id: 'p', name: 'Repo', path: '/repo' });
    expect(controller.sessions().map(item => item.id)).toEqual(['head']);
    expect(controller.worktrees()['/repo']?.[0]?.path).toBe('/tree');
    expect(controller.error()).toContain('offline');
  });
  it('authoritative empty directory replaces stale app summaries', async () => {
    app.sessions.set([{ id: 'stale', title: 'stale', directory: '/repo', updated: 10 }]);
    const controller = module.createProjectsController(); handle = () => ({ data: [], cursor: {} });
    await controller.loadDirectory('/repo', true);
    expect(controller.sessions()).toEqual([]);
  });
  it('fences old-host pages even after the controller binds to the new host', async () => {
    const controller = module.createProjectsController(), late = deferred();
    handle = () => late.promise; const previous = controller.loadDirectory('/repo');
    advanceGeneration(); handle = path => path === '/api/session/active' ? {} : { available: true, directories: [], pinnedSessionIds: [] };
    await controller.refresh(); late.resolve({ data: [row('old-host')], cursor: {} }); await previous;
    expect(controller.sessions()).toEqual([]);
    expect(controller.pending()).toEqual([]);
  });
  it('fences page completion after unmount', async () => {
    const controller = module.createProjectsController(), late = deferred(); handle = () => late.promise;
    const work = controller.loadDirectory('/repo'); controller.dispose(); late.resolve({ data: [row('late')], cursor: {} }); await work;
    expect(controller.sessions()).toEqual([]);
  });
  it('searches all directories, not the summary cache, and rejects out-of-order results', async () => {
    const controller = module.createProjectsController(), late = deferred();
    handle = path => path.includes('search=old') ? late.promise : { data: [row('new', '/another')], cursor: {} };
    const old = controller.search('old'); await controller.search('new'); late.resolve({ data: [row('old')], cursor: {} }); await old;
    expect(controller.searchResults().map(item => item.id)).toEqual(['new']);
    expect(request.mock.calls[0]?.[0]).not.toContain('directory=');
  });
  it('uses exact pin and Host archive protocols and preserves failed mutations', async () => {
    const controller = module.createProjectsController(); await controller.refresh();
    const session = controller.sessions()[0]!;
    handle = () => null; await controller.mutate(session, 'pin');
    expect(request).toHaveBeenCalledWith('/api/yuri/session-index/session/head/pin', 'POST');
    expect(controller.pins()).toEqual(['head']);
    handle = () => { throw Object.assign(new Error('not found'), { status: 404 }); }; await controller.mutate(session, 'pin');
    expect(request).toHaveBeenLastCalledWith('/api/yuri/session-index/session/head/pin', 'DELETE');
    expect(controller.pins()).toEqual([]);
    expect(controller.error()).toBe('');
    handle = () => { throw new Error('offline'); }; await controller.mutate(session, 'archive');
    expect(controller.sessions()).toHaveLength(1);
    handle = path => path.startsWith('/api/session?') ? { data: [], cursor: {} } : { session: { ...row('head'), time: { updated: 10, archived: 1 } } }; await controller.mutate(session, 'archive');
    expect(request).toHaveBeenLastCalledWith('/api/yuri/sessions/head/archive', 'PUT', expect.objectContaining({ directory: '/repo', archivedAt: expect.any(Number) }));
    expect(controller.sessions()).toEqual([]);
  });
  it('validates user-requested worktree creation and never creates after host change', async () => {
    const controller = module.createProjectsController(), late = deferred(); handle = () => late.promise;
    const work = controller.createWorktree({ id: 'p', name: 'Repo', path: '/repo' }, 'feature', 'folder', 'main');
    advanceGeneration(); late.resolve({ ok: true }); await work;
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]).toEqual(['/api/git/worktrees/validate?directory=%2Frepo', 'POST', { mode: 'new', branchName: 'feature', worktreeName: 'folder', startRef: 'main' }]);
  });
  it('renames through official PATCH and preserves the old title on failure', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const session = controller.sessions()[0]!;
    handle = () => { throw new Error('offline'); }; await controller.mutate(session, 'rename', 'Changed');
    expect(controller.sessions()[0]?.title).toBe('head');
    handle = path => path.endsWith('/metadata') ? { metadata: {} } : null; await controller.mutate(session, 'rename', ' Changed ');
    expect(request).toHaveBeenLastCalledWith('/api/session/head', 'PATCH', { title: 'Changed' });
    expect(controller.sessions()[0]?.title).toBe('Changed');
  });
  it('creates an existing-branch worktree only after validation and keeps unrelated worktrees on removal', async () => {
    const controller = module.createProjectsController();
    const project = { id: 'p', name: 'Repo', path: '/repo' };
    let deleted = false;
    handle = (path, method) => path.startsWith('/api/session?') ? { data: [], cursor: {} } : path.includes('/validate') ? { ok: true } : method === 'DELETE' ? (deleted = true, { success: true }) : method === 'POST' ? { path: '/tree' } : [{ path: '/other', branch: 'other', name: 'other' }, ...(!deleted ? [{ path: '/tree', branch: 'feature', name: 'tree' }] : [])];
    expect(await controller.createWorktree(project, 'feature', 'tree', '', 'existing')).toBe('/tree');
    expect(request.mock.calls[0]?.[2]).toEqual({ mode: 'existing', existingBranch: 'feature', worktreeName: 'tree' });
    await controller.removeWorktree(project, { path: '/tree', branch: 'feature', name: 'tree' }, true);
    expect(request).toHaveBeenCalledWith('/api/git/worktrees?directory=%2Frepo', 'DELETE', { directory: '/tree', deleteLocalBranch: true });
    expect(controller.worktrees()['/repo']?.map(tree => tree.path)).toEqual(['/other']);
  });
  it('never removes the main workspace', async () => {
    const controller = module.createProjectsController();
    await controller.removeWorktree({ id: 'p', name: 'Repo', path: '/repo' }, { path: '/repo', branch: 'main', name: 'repo' }, true);
    expect(request).not.toHaveBeenCalled();
  });
  it('formats the same compact path alias and excludes system sessions', () => {
    expect(module.projectPathHint('/home/person/Code/github/yuri')).toBe('Code/github');
    expect(module.projectsSessionPage({ data: [row('ok'), { ...row('worker'), metadata: { yuri: { scheduledTask: { taskID: 't' } } } }, { ...row('delegated'), metadata: { yuri: { worker: { parentSessionID: 'ok' } } } }], cursor: {} }).sessions.map(item => item.id)).toEqual(['ok']);
  });
  it('uses Host ranks, preserves unloaded ranks, and promotes only new activity', async () => {
    const controller = module.createProjectsController();
    app.sessions.set([{ id: 'a', title: 'a', directory: '/repo', updated: 10 }, { id: 'b', title: 'b', directory: '/repo', updated: 20 }]);
    let snapshot = { revision: 1, sessionOrderByScope: { '/repo': ['a', 'hidden', 'b'], '/other': ['untouched'] }, sessionOrderActivityByScope: { '/repo': { a: 10, b: 20 }, '/other': {} } };
    handle = (path, method, body) => {
      if (method === 'POST') { const input = body as { scopeKey: string; order: string[]; activity: Record<string, number> }; snapshot = { ...snapshot, revision: snapshot.revision + 1, sessionOrderByScope: { ...snapshot.sessionOrderByScope, [input.scopeKey]: input.order }, sessionOrderActivityByScope: { ...snapshot.sessionOrderActivityByScope, [input.scopeKey]: input.activity } }; }
      return snapshot;
    };
    await controller.loadOrder(); expect(controller.byDirectory().get('/repo')?.map(row => row.id)).toEqual(['a', 'b']);
    await controller.reorder('/repo', 'b', 'a');
    expect(request).toHaveBeenLastCalledWith('/api/session-folders/order', 'POST', { scopeKey: '/repo', order: ['b', 'a', 'hidden'], activity: { a: 10, b: 20 }, onlyIfAbsent: false });
    expect(controller.order()?.sessionOrderByScope['/other']).toEqual(['untouched']);
    app.sessions.set([{ id: 'a', title: 'a', directory: '/repo', updated: 30 }, { id: 'b', title: 'b', directory: '/repo', updated: 20 }]);
    expect(controller.byDirectory().get('/repo')?.map(row => row.id)).toEqual(['a', 'b']);
  });
  it('promotes the owning project only after a successful session reorder, including task rows', async () => {
    const controller = module.createProjectsController();
    app.projects.set([{ id: 'owner', name: 'Project', path: '/repo' }]);
    app.sessions.set([{ id: 'a', title: 'a', directory: '/repo', updated: 10 }, { id: 'b', title: 'b', directory: '/repo', updated: 20 }]);
    const promotions: unknown[] = [];
    let fail = true;
    handle = (path, method, body) => {
      if (path === '/api/config/settings') { promotions.push(body); return {}; }
      if (method === 'POST' && fail) throw new Error('offline');
      return { revision: 1, sessionOrderByScope: {}, sessionOrderActivityByScope: {} };
    };
    await controller.reorder('/repo', 'b', 'a', undefined, 'owner');
    expect(promotions).toEqual([]);
    fail = false;
    await controller.reorder('/repo', 'b', 'a', undefined, 'owner');
    await controller.reorder('__tasks__', 'b', 'a');
    expect(promotions).toEqual(Array(2).fill({ promoteProjects: { activity: { owner: expect.any(Number) } } }));
  });
  it('keeps confirmed order on failed writes and ignores prior generation responses during same-Host recovery', async () => {
    const controller = module.createProjectsController();
    app.sessions.set([{ id: 'a', title: 'a', directory: '/repo', updated: 10 }, { id: 'b', title: 'b', directory: '/repo', updated: 20 }]);
    const snapshot = { revision: 5, sessionOrderByScope: { '/repo': ['a', 'b'] }, sessionOrderActivityByScope: { '/repo': { a: 10, b: 20 } } };
    handle = (_path, method) => { if (method === 'POST') throw new Error('write failed'); return snapshot; };
    await controller.loadOrder(); await controller.reorder('/repo', 'b', 'a');
    expect(controller.byDirectory().get('/repo')?.map(row => row.id)).toEqual(['a', 'b']);
    const late = deferred(); handle = () => late.promise; const read = controller.loadOrder();
    advanceGeneration(); handle = path => path === '/api/session/active' ? {} : path === '/api/session-folders/order' ? { revision: 6, sessionOrderByScope: {}, sessionOrderActivityByScope: {} } : { available: true, directories: [] };
    await controller.refresh(); late.resolve(snapshot); await expect(read).rejects.toThrow('page_operation_stale');
    expect(controller.order()?.revision).toBe(6);
  });
  it('enumerates paginated descendants before archiving and restores ancestors before children', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    const child = { ...row('child'), parentID: 'head' }, grandchild = { ...row('grandchild'), parentID: 'child' };
    const entities = { head: row('head'), child, grandchild };
    handle = (path, _method, body) => {
      if (path.startsWith('/api/session?')) return path.includes('parentID=head') && !path.includes('cursor=child-next') ? { data: [], cursor: { next: 'child-next' } } : { data: path.includes('parentID=head') ? [child] : path.includes('parentID=child') ? [grandchild] : [], cursor: {} };
      const id = path.split('/').at(-2)! as keyof typeof entities;
      return { session: { ...entities[id], time: { updated: 10, archived: (body as { archivedAt: number }).archivedAt } } };
    };
    await controller.mutate(root, 'archive');
    expect(controller.undoRows().map(row => row.id).sort()).toEqual(['child', 'grandchild', 'head']);
    expect(controller.sessions()).toEqual([]);
    const start = request.mock.calls.length; await controller.undoArchive();
    expect(request.mock.calls.slice(start).map(([path]) => path)).toEqual(['/api/yuri/sessions/head/archive', '/api/yuri/sessions/child/archive', '/api/yuri/sessions/grandchild/archive']);
    expect(controller.sessions().map(row => row.id)).toEqual(['head']); expect(controller.undoRows()).toEqual([]);
  });
  it('never mutates a partial child catalog and preserves independently failed archives for retry', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    handle = () => { throw new Error('child snapshot failed'); }; await controller.mutate(root, 'archive');
    expect(request.mock.calls.filter(([, method]) => method === 'PUT')).toHaveLength(0);
    expect(controller.sessions()).toHaveLength(1);
    handle = (path, _method, body) => {
      if (path.startsWith('/api/session?')) return { data: path.includes('parentID=head') ? [{ ...row('child'), parentID: 'head' }] : [], cursor: {} };
      if (path.includes('/child/')) throw new Error('child archive failed');
      return { session: { ...row('head'), time: { updated: 10, archived: (body as { archivedAt: number }).archivedAt } } };
    };
    await controller.mutate(root, 'archive'); expect(controller.undoRows().map(row => row.id)).toEqual(['head']);
    await controller.undoArchive(); expect(controller.sessions().map(row => row.id)).toEqual(['head']);
  });
  it('does not unarchive descendants that were archived before the operation', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    handle = (path, _method, body) => path.startsWith('/api/session?') ? { data: path.includes('parentID=head') ? [{ ...row('old-archive'), parentID: 'head', time: { updated: 10, archived: 1 } }] : [], cursor: {} } : { session: { ...row('head'), time: { updated: 10, archived: (body as { archivedAt: number }).archivedAt } } };
    await controller.mutate(root, 'archive'); expect(controller.undoRows().map(row => row.id)).toEqual(['head']);
    expect(request.mock.calls.filter(([path, method]) => method === 'PUT' && path.includes('old-archive'))).toEqual([]);
  });
  it('retains failed undo entries and waits for parent restoration before restoring descendants', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    handle = (path, _method, body) => path.startsWith('/api/session?') ? { data: path.includes('parentID=head') ? [{ ...row('child'), parentID: 'head' }] : [], cursor: {} } : { session: { ...row(path.includes('/child/') ? 'child' : 'head'), ...(path.includes('/child/') ? { parentID: 'head' } : {}), time: { updated: 10, archived: (body as { archivedAt: number }).archivedAt } } };
    await controller.mutate(root, 'archive');
    const normal = handle; handle = path => { if (path.includes('/head/')) throw new Error('parent restore failed'); throw new Error('child must not restore yet'); };
    const before = request.mock.calls.length; await controller.undoArchive();
    expect(request.mock.calls.slice(before).map(([path]) => path)).toEqual(['/api/yuri/sessions/head/archive']);
    expect(controller.undoRows()).toHaveLength(2);
    handle = normal; await controller.undoArchive(); expect(controller.undoRows()).toEqual([]);
  });
  it('ignores archive replies after a Host switch and never installs old undo actions', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!, late = deferred();
    handle = path => path.startsWith('/api/session?') ? { data: [], cursor: {} } : late.promise;
    const archive = controller.mutate(root, 'archive');
    for (let i = 0; i < 5; i++) await Promise.resolve();
    advanceGeneration();
    handle = path => path === '/api/session/active' ? {} : path === '/api/session-folders/order' ? { revision: 0, sessionOrderByScope: {}, sessionOrderActivityByScope: {} } : { available: true, directories: [] };
    await controller.refresh(); late.resolve({ session: { ...row('head'), time: { archived: 1 } } }); await archive;
    expect(controller.undoRows()).toEqual([]); expect(controller.pending()).toEqual([]);
  });
  it('expires archive Undo after five seconds without restoring archived rows', async () => {
    const controller = module.createProjectsController(); await controller.refresh();
    const root = controller.sessions()[0]!;
    handle = (path, _method, body) => path.startsWith('/api/session?') ? { data: [], cursor: {} } : { session: { ...row(root.id), time: { archived: (body as { archivedAt: number }).archivedAt } } };
    await controller.mutate(root, 'archive');
    expect(controller.archiveUndoDeadline()).toBe(Date.now() + 5000);
    const archived = request.mock.calls.length;
    vi.advanceTimersByTime(4999);
    expect(controller.undoRows()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await controller.undoArchive();
    expect(controller.undoRows()).toEqual([]);
    expect(controller.sessions()).toEqual([]);
    expect(request.mock.calls).toHaveLength(archived);
  });
  it('queues smart titles through the existing metadata merge patch without replacing other metadata', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    handle = () => ({ metadata: { yuri: { titleRefresh: { requestedAt: 1 } } } });
    await controller.smartTitle(root);
    expect(request).toHaveBeenLastCalledWith('/api/yuri/sessions/head/metadata', 'PUT', { directory: '/repo', patch: { yuri: { titleRefresh: expect.objectContaining({ lastAutoTitle: 'head', requestedAt: expect.any(Number), isGenerating: null, lastError: null, failedAt: null }) } } });
    expect(controller.sessions()[0]?.title).toBe('head');
  });
  it('refuses message sync while authoritatively busy and reads the native projection when idle', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    handle = () => ({ data: { head: { type: 'running' } } }); const start = request.mock.calls.length;
    await controller.syncMessages(root); expect(request.mock.calls.slice(start)).toHaveLength(1);
    expect(invalidateSessionHistoryValidation).not.toHaveBeenCalled();
    handle = path => path === '/api/session/active' ? { data: {} } : { data: [], cursor: {} };
    await controller.syncMessages(root); expect(request.mock.calls.at(-1)?.[0]).toBe('/api/session/head/message?directory=%2Frepo&limit=20&order=desc');
    expect(invalidateSessionHistoryValidation).toHaveBeenCalledWith({ kind: 'session', id: 'head', directory: '/repo', title: 'head' });
    expect(controller.notice()).toContain('refreshTranscriptSuccess');
  });
  it('closes only the selected project and retains metadata on surviving projects', async () => {
    const controller = module.createProjectsController(); const survivor = { id: 'b', path: '/b', label: 'B', icon: 'custom', defaultModel: { id: 'm' } };
    app.projects.set([{ id: 'a', path: '/a', name: 'A' }, { id: 'b', path: '/b', name: 'B' }]);
    handle = (_path, method, body) => method === 'PUT' ? body : { projects: [{ id: 'a', path: '/a', label: 'A' }, survivor], activeProjectId: 'a', unrelatedSetting: true };
    await controller.updateProjectCatalog('close', 'a');
    expect(request).toHaveBeenLastCalledWith('/api/config/settings', 'PUT', { projects: [survivor], activeProjectId: 'b' });
    expect(app.projects().map(project => project.id)).toEqual(['b']);
    expect(request.mock.calls.some(([path]) => path.includes('/archive'))).toBe(false);
  });
  it('reads Host worktree ranks and writes CAS order retaining absent paths', async () => {
    const controller = module.createProjectsController(), project = { id: 'p', name: 'Repo', path: '/repo' };
    let order = { projectDirectory: '/repo', revision: 3, orderedPaths: ['/b', '/missing', '/a'] };
    handle = (path, method, body) => {
      if (path.startsWith('/api/git/worktrees')) return [{ path: '/repo', name: 'main', branch: 'main' }, { path: '/a', name: 'a', branch: 'a' }, { path: '/b', name: 'b', branch: 'b' }];
      if (method === 'PUT') { order = { ...order, revision: 4, orderedPaths: (body as { orderedPaths: string[] }).orderedPaths }; return { revision: 4, projectDirectory: '/repo' }; }
      return order;
    };
    await controller.loadWorktrees(project);
    expect(controller.orderedWorktrees(project).map(tree => tree.path)).toEqual(['/b', '/a']);
    await controller.reorderWorktree(project, '/a', '/b');
    expect(request).toHaveBeenCalledWith('/api/yuri/message-queue/worktrees/order', 'PUT', { requestID: expect.any(String), projectDirectory: '/repo', expectedRevision: 3, orderedPaths: ['/a', '/b', '/missing'] });
    expect(controller.orderedWorktrees(project).map(tree => tree.path)).toEqual(['/a', '/b']);
  });
  it('rebases worktree order once on CAS conflict without optimistic data loss', async () => {
    const controller = module.createProjectsController(), project = { id: 'p', name: 'Repo', path: '/repo' };
    controller.worktrees.set({ '/repo': [{ path: '/a', name: 'a', branch: 'a' }, { path: '/b', name: 'b', branch: 'b' }] });
    let writes = 0;
    handle = (_path, method) => {
      if (method === 'PUT') { writes++; if (writes === 1) throw Object.assign(new Error('revision_conflict'), { status: 409 }); return { revision: 6 }; }
      return { projectDirectory: '/repo', revision: writes > 1 ? 6 : writes ? 5 : 3, orderedPaths: writes > 1 ? ['/b', '/a'] : ['/a', '/b'] };
    };
    await controller.reorderWorktree(project, '/b', '/a');
    expect(request.mock.calls.filter(([, method]) => method === 'PUT').map(([, , body]) => (body as { expectedRevision: number }).expectedRevision)).toEqual([3, 5]);
    expect(controller.orderedWorktrees(project).map(tree => tree.path)).toEqual(['/b', '/a']);
    handle = () => { throw new Error('offline'); }; await controller.reorderWorktree(project, '/a', '/b');
    expect(controller.orderedWorktrees(project).map(tree => tree.path)).toEqual(['/b', '/a']);
  });
  it('does not treat a failed dirty read as clean and fences an old Host status', async () => {
    const controller = module.createProjectsController(), tree = { path: '/tree', name: 'tree', branch: 'feature' };
    handle = () => ({ isClean: false }); await controller.loadWorktreeStatus(tree);
    handle = () => { throw new Error('offline'); }; expect(await controller.loadWorktreeStatus(tree)).toBeUndefined();
    expect(controller.dirty()['/tree']).toBe(true);
    const late = deferred(); handle = () => late.promise; const read = controller.loadWorktreeStatus(tree); advanceGeneration();
    late.resolve({ isClean: true }); await read; expect(controller.dirty()['/tree']).toBe(true);
  });
  it('archives all worktree root pages before removal and retries remote deletion independently', async () => {
    const controller = module.createProjectsController(), project = { id: 'p', name: 'Repo', path: '/repo' }, tree = { path: '/tree', name: 'tree', branch: 'refs/heads/feature' };
    let removed = false, remoteFails = true;
    handle = (path, method, body) => {
      if (path.startsWith('/api/session?')) return path.includes('parentID=null') ? { data: [row(path.includes('cursor=') ? 'second' : 'first', '/tree')], cursor: { next: path.includes('cursor=') ? null : 'opaque+=' } } : { data: [], cursor: {} };
      if (path.endsWith('/archive')) return { session: { ...row(path.includes('/first/') ? 'first' : 'second', '/tree'), time: { updated: 10, archived: (body as { archivedAt: number }).archivedAt } } };
      if (path.startsWith('/api/git/remote-branches')) { if (remoteFails) throw new Error('remote unavailable'); return { success: true }; }
      if (method === 'DELETE') { removed = true; return { success: true }; }
      if (path.includes('/message-queue/')) return { projectDirectory: '/repo', revision: 0, orderedPaths: [] };
      return removed ? [] : [tree];
    };
    await controller.loadWorktrees(project); expect(await controller.removeWorktree(project, tree, true, true)).toBe(true);
    const writes = request.mock.calls.filter(([, method]) => method === 'PUT' || method === 'DELETE');
    expect(writes.map(([path]) => path)).toEqual(['/api/yuri/sessions/second/archive', '/api/yuri/sessions/first/archive', '/api/git/worktrees?directory=%2Frepo', '/api/git/remote-branches?directory=%2Frepo']);
    expect(writes.at(-1)?.[2]).toEqual({ branch: 'feature' });
    expect(controller.remoteDeletes()).toHaveLength(1); expect(controller.worktrees()['/repo']).toEqual([]);
    remoteFails = false; const before = request.mock.calls.length; await controller.deleteRemote(project, tree);
    expect(request.mock.calls.slice(before)).toEqual([['/api/git/remote-branches?directory=%2Frepo', 'DELETE', { branch: 'feature' }]]);
    expect(controller.remoteDeletes()).toEqual([]);
  });
  it('never removes worktrees after incomplete session inventory or failed archive', async () => {
    const project = { id: 'p', name: 'Repo', path: '/repo' }, tree = { path: '/tree', name: 'tree', branch: 'feature' };
    const controller = module.createProjectsController();
    handle = () => { throw new Error('inventory unavailable'); }; await controller.removeWorktree(project, tree, false);
    expect(request.mock.calls.some(([, method]) => method === 'DELETE')).toBe(false);
    handle = path => { if (path.startsWith('/api/session?')) return { data: path.includes('parentID=null') ? [row('root', '/tree')] : [], cursor: {} }; throw new Error('archive failed'); };
    await controller.removeWorktree(project, tree, false);
    expect(request.mock.calls.some(([, method]) => method === 'DELETE')).toBe(false);
  });
  it('retains failed descendants when their archived parent disappears from deletion retry pages', async () => {
    let controller = module.createProjectsController();
    const project = { id: 'p', name: 'Repo', path: '/repo' }, tree = { path: '/tree', name: 'tree', branch: 'feature' };
    const root = row('root', '/tree'), child = { ...row('child', '/tree'), parentID: 'root' };
    let parentArchived = false, childFails = true, catalogFails = false;
    handle = (path, method, body) => {
      if (path.startsWith('/api/session?')) {
        if (catalogFails && path.includes('parentID=root')) throw new Error('child inventory unavailable');
        if (path.includes('parentID=null')) return { data: parentArchived ? [] : [root], cursor: {} };
        if (path.includes('parentID=root') && !path.includes('cursor=')) return { data: [], cursor: { next: 'child-page+=' } };
        return { data: path.includes('parentID=root') ? [child] : [], cursor: {} };
      }
      if (path.endsWith('/archive')) {
        const entity = path.includes('/child/') ? child : root;
        if (entity.id === 'child' && childFails) throw new Error('child archive failed');
        if (entity.id === 'root') parentArchived = true;
        return { session: { ...entity, time: { updated: 10, archived: (body as { archivedAt: number }).archivedAt } } };
      }
      if (method === 'DELETE') return { success: true };
      if (path.includes('/message-queue/')) return { projectDirectory: '/repo', revision: 0, orderedPaths: [] };
      return [];
    };
    await controller.removeWorktree(project, tree, false);
    expect(parentArchived).toBe(true);
    expect(request.mock.calls.some(([, method]) => method === 'DELETE')).toBe(false);
    controller.dispose(); controller = module.createProjectsController();
    const beforeRetry = request.mock.calls.length;
    await controller.removeWorktree(project, tree, false);
    expect(request.mock.calls.slice(beforeRetry).some(([path, method]) => path.includes('/child/archive') && method === 'PUT')).toBe(true);
    expect(request.mock.calls.some(([, method]) => method === 'DELETE')).toBe(false);
    expect(request.mock.calls.some(([path]) => path.includes('cursor=child-page%2B%3D'))).toBe(true);
    catalogFails = true; const beforeFailedInventory = request.mock.calls.length;
    await controller.removeWorktree(project, tree, false);
    expect(request.mock.calls.slice(beforeFailedInventory).some(([, method]) => method === 'PUT' || method === 'DELETE')).toBe(false);
    catalogFails = false;
    childFails = false;
    const beforeSuccess = request.mock.calls.length;
    expect(await controller.removeWorktree(project, tree, false)).toBe(true);
    const mutations = request.mock.calls.slice(beforeSuccess).filter(([, method]) => method === 'PUT' || method === 'DELETE');
    expect(mutations.map(([path]) => path)).toEqual(['/api/yuri/sessions/child/archive', '/api/git/worktrees?directory=%2Frepo']);
  });
  it('requires every worktree descendant page before any archive or deletion write', async () => {
    const controller = module.createProjectsController(), project = { id: 'p', name: 'Repo', path: '/repo' }, tree = { path: '/tree', name: 'tree', branch: 'feature' };
    handle = path => {
      if (path.includes('parentID=null')) return { data: [row('first', '/tree'), row('second', '/tree')], cursor: {} };
      if (path.includes('parentID=first')) return { data: [], cursor: {} };
      throw new Error('second subtree unavailable');
    };
    await controller.removeWorktree(project, tree, false);
    expect(request.mock.calls.some(([, method]) => method === 'PUT' || method === 'DELETE')).toBe(false);
    expect(controller.error()).toContain('second subtree unavailable');
  });
  it('blocks directory deletion when an archive response does not confirm archived state', async () => {
    const controller = module.createProjectsController(), project = { id: 'p', name: 'Repo', path: '/repo' }, tree = { path: '/tree', name: 'tree', branch: 'feature' };
    handle = path => path.startsWith('/api/session?') ? { data: path.includes('parentID=null') ? [row('root', '/tree')] : [], cursor: {} } : { session: row('root', '/tree') };
    await controller.removeWorktree(project, tree, false);
    expect(controller.error()).toContain('not confirmed');
    expect(request.mock.calls.some(([, method]) => method === 'DELETE')).toBe(false);
  });
  it('preserves worktrees and never deletes remote branches when local removal fails', async () => {
    const controller = module.createProjectsController(), project = { id: 'p', name: 'Repo', path: '/repo' }, tree = { path: '/tree', name: 'tree', branch: 'feature' };
    controller.worktrees.set({ '/repo': [tree] });
    handle = (path, method) => { if (path.startsWith('/api/session?')) return { data: [], cursor: {} }; if (method === 'DELETE') return { success: false }; throw new Error('unexpected request'); };
    expect(await controller.removeWorktree(project, tree, true, true)).toBeUndefined();
    expect(controller.worktrees()['/repo']).toEqual([tree]); expect(controller.remoteDeletes()).toEqual([]);
    expect(request.mock.calls.some(([path]) => path.includes('remote-branches'))).toBe(false);
  });
  it('does not continue destructive work on a newly selected Host', async () => {
    const controller = module.createProjectsController(), project = { id: 'p', name: 'Repo', path: '/repo' }, tree = { path: '/tree', name: 'tree', branch: 'feature' }, late = deferred();
    handle = (path, method) => path.startsWith('/api/session?') ? { data: [], cursor: {} } : method === 'DELETE' ? late.promise : [];
    const work = controller.removeWorktree(project, tree, true, true);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    advanceGeneration(); const before = request.mock.calls.length; late.resolve({ success: true }); await work;
    expect(request.mock.calls.length).toBe(before); expect(controller.remoteDeletes()).toEqual([]);
  });
  it('ignores old Host worktree ranks and preserves equal-revision references', async () => {
    const controller = module.createProjectsController(), project = { id: 'p', name: 'Repo', path: '/repo' };
    handle = () => ({ projectDirectory: '/repo', revision: 4, orderedPaths: ['/tree'] }); await controller.loadTreeOrder(project);
    const before = controller.treeOrders(); await controller.loadTreeOrder(project); expect(controller.treeOrders()).toBe(before);
    const late = deferred(); handle = () => late.promise; const work = controller.loadTreeOrder(project); advanceGeneration();
    late.resolve({ projectDirectory: '/repo', revision: 9, orderedPaths: ['/stale'] }); await expect(work).rejects.toThrow('page_operation_stale');
    expect(controller.treeOrders()).toBe(before);
  });
  it('shares concurrent worktree order reads instead of multiplying event traffic', async () => {
    const controller = module.createProjectsController(), project = { id: 'p', name: 'Repo', path: '/repo' }, late = deferred();
    handle = () => late.promise;
    const reads = Array.from({ length: 50 }, () => controller.loadTreeOrder(project));
    expect(request).toHaveBeenCalledTimes(1);
    late.resolve({ projectDirectory: '/repo', revision: 1, orderedPaths: [] }); await Promise.all(reads);
    expect(controller.treeOrders()['/repo']?.revision).toBe(1);
  });
  it('reconciles an ACKed worktree drop with reads only after its follow-up GET fails', async () => {
    const controller = module.createProjectsController(), project = { id: 'p', name: 'Repo', path: '/repo' };
    controller.worktrees.set({ '/repo': [{ path: '/a', name: 'a', branch: 'a' }, { path: '/b', name: 'b', branch: 'b' }] });
    let writes = 0, recover = false;
    handle = (_path, method) => {
      if (method === 'PUT') { writes++; return { projectDirectory: '/repo', revision: 2 }; }
      if (writes && !recover) throw new Error('ACK read failed');
      return { projectDirectory: '/repo', revision: writes ? 2 : 1, orderedPaths: writes ? ['/b', '/a'] : ['/a', '/b'] };
    };
    await controller.reorderWorktree(project, '/b', '/a');
    expect(controller.error()).toContain('ACK read failed'); expect(writes).toBe(1);
    expect(controller.orderedWorktrees(project).map(row => row.path)).toEqual(['/a', '/b']);
    recover = true; const before = request.mock.calls.length; await controller.loadTreeOrder(project);
    expect(request.mock.calls.slice(before).every(([, method]) => method === undefined)).toBe(true);
    expect(writes).toBe(1); expect(controller.orderedWorktrees(project).map(row => row.path)).toEqual(['/b', '/a']);
  });
  it('does not turn a queued old-Host order event into a new-Host read', async () => {
    const controller = module.createProjectsController();
    controller.worktrees.set({ '/repo': [] });
    emit({ key: 'global', data: JSON.stringify({ type: 'yuri:message-queue-changed', data: {} }) });
    app.connection.set({ id: 'different-host' });
    const before = request.mock.calls.length; await vi.advanceTimersByTimeAsync(120);
    expect(request.mock.calls).toHaveLength(before);
  });
  it('rejects cross-directory and pinned-to-unpinned drop identities without writes', async () => {
    const controller = module.createProjectsController();
    app.sessions.set([{ id: 'a', title: 'a', directory: '/repo', updated: 10 }, { id: 'b', title: 'b', directory: '/other', updated: 20 }]);
    controller.pins.set(['a']);
    await controller.reorder('/repo', 'a', 'b'); await controller.reorder('__pinned__', 'a', 'b');
    expect(request.mock.calls.some(([, method]) => method === 'POST')).toBe(false);
  });
  it('persists the exact visible body subset, retaining collapsed ranks and full activity like Web', async () => {
    const controller = module.createProjectsController(), ids = ['a', 'b', 'c', 'd', 'e'];
    app.sessions.set(ids.map((id, i) => ({ id, title: id, directory: '/repo', updated: 50 - i })));
    const activity = Object.fromEntries(ids.map((id, i) => [id, 50 - i]));
    handle = (_path, _method, body) => ({ revision: 1, sessionOrderByScope: { '/repo': body ? (body as { order: string[] }).order : ids }, sessionOrderActivityByScope: { '/repo': activity } });
    await controller.reorder('/repo', 'a', 'e', ['a', 'b', 'e']);
    expect(request).toHaveBeenLastCalledWith('/api/session-folders/order', 'POST', { scopeKey: '/repo', order: ['b', 'e', 'a', 'c', 'd'], activity, onlyIfAbsent: false });
  });
  it('bounds visible-subset validation and hidden-rank preservation at a 500-session drop', async () => {
    const controller = module.createProjectsController(), ids = Array.from({ length: 500 }, (_, i) => `row-${i}`);
    let identityReads = 0;
    const rows = ids.map((id, i) => Object.defineProperty({ id, title: id, directory: '/repo', updated: 1000 - i, pinned: false, archived: false }, 'id', { enumerable: true, get: () => { identityReads++; return id; } }));
    controller.buckets.set({ '/repo': { sessions: rows, cursor: null, loaded: true, hasMore: false } });
    const baseline = Object.fromEntries(ids.map((id, i) => [id, 1000 - i]));
    handle = (_path, _method, body) => ({ revision: 1, sessionOrderByScope: { '/repo': body ? (body as { order: string[] }).order : ids }, sessionOrderActivityByScope: { '/repo': baseline } });
    const visible = ids.filter((_, i) => i % 2 === 0 || i === 499);
    await controller.reorder('/repo', 'row-0', 'row-499', visible);
    expect(request.mock.calls).toHaveLength(2); expect(identityReads).toBeLessThan(20_000);
    expect(request.mock.calls.filter(([, method]) => method === 'POST')).toHaveLength(1);
  });
  it('retires the real page-operation lane while covered and only reads on same-Host reactivation', async () => {
    let active = true;
    const controller = module.createProjectsController(() => active), late = deferred();
    handle = () => late.promise; const read = controller.loadDirectory('/repo');
    active = false; effects.forEach(work => work());
    late.resolve({ data: [row('covered')], cursor: {} }); await read;
    expect(controller.sessions()).toEqual([]); expect(controller.pending()).toEqual([]);
    active = true; effects.forEach(work => work());
    handle = path => path === '/api/session/active' ? {} : path === '/api/session-folders/order' ? { revision: 0, sessionOrderByScope: {}, sessionOrderActivityByScope: {} } : { available: true, directories: [], pinnedSessionIds: [] };
    const before = request.mock.calls.length; await controller.refresh();
    expect(controller.current()).toBe(true); expect(request.mock.calls.slice(before).every(([, method]) => method === undefined)).toBe(true);
  });
  it('writes the narrow manual title intent before PATCH and fences the second write on Host switch', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    handle = path => path.endsWith('/metadata') ? { metadata: { yuri: {} } } : null;
    const before = request.mock.calls.length; await controller.mutate(root, 'rename', ' Changed ');
    expect(request.mock.calls.slice(before)).toEqual([
      ['/api/yuri/sessions/head/metadata', 'PUT', { directory: '/repo', patch: { yuri: { titleAuthority: { sessionID: 'head', title: 'Changed', revision: expect.any(String), source: 'manual' }, titleRefresh: { activityUpdatedAt: 10, isGenerating: null, requestedAt: null, lastError: null, failedAt: null } } } }],
      ['/api/session/head', 'PATCH', { title: 'Changed' }],
    ]);
    const late = deferred(); handle = () => late.promise; const started = request.mock.calls.length;
    const work = controller.mutate(root, 'rename', 'Old Host'); advanceGeneration(); late.resolve({ metadata: {} }); await work;
    expect(request.mock.calls.slice(started)).toHaveLength(1);
  });
  it('does not PATCH after failed title-intent writes and keeps authoritative activity ranks', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    handle = () => { throw new Error('intent failed'); }; const before = request.mock.calls.length;
    await controller.mutate(root, 'rename', 'Changed');
    expect(controller.sessions()[0]?.title).toBe('head'); expect(controller.sessions()[0]?.activity).toBe(10);
    expect(request.mock.calls.slice(before).some(([, method]) => method === 'PATCH')).toBe(false);
  });
  it('keeps partially archived roots as explicit retry actions even after they disappear from the visible catalog', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    let fail = true, parentArchived = false;
    handle = (path, _method, body) => {
      if (path.startsWith('/api/session?')) return { data: path.includes('parentID=head') ? [{ ...row('child'), parentID: 'head' }] : [], cursor: {} };
      if (path.includes('/child/') && fail) throw new Error('child failed');
      if (path.includes('/head/')) parentArchived = true;
      return { session: { ...row(path.includes('/head/') ? 'head' : 'child'), ...(path.includes('/child/') ? { parentID: 'head' } : {}), time: { updated: 10, archived: (body as { archivedAt: number }).archivedAt } } };
    };
    await controller.mutate(root, 'archive'); expect(parentArchived).toBe(true); expect(controller.sessions()).toEqual([]);
    expect(controller.archiveFailures().map(row => row.id)).toEqual(['head']);
    fail = false; const before = request.mock.calls.length; await controller.mutate(controller.archiveFailures()[0]!, 'archive');
    expect(controller.archiveFailures()).toEqual([]);
    expect(request.mock.calls.slice(before).filter(([, method]) => method === 'PUT').map(([path]) => path)).toEqual(['/api/yuri/sessions/child/archive']);
  });
  it('never removes a session on an archive response that did not confirm archival', async () => {
    const controller = module.createProjectsController(); await controller.refresh(); const root = controller.sessions()[0]!;
    handle = path => path.startsWith('/api/session?') ? { data: [], cursor: {} } : { session: row('head') };
    await controller.mutate(root, 'archive'); expect(controller.sessions()).toHaveLength(1); expect(controller.undoRows()).toEqual([]);
    expect(controller.error()).toContain('not confirmed'); expect(controller.archiveFailures()).toHaveLength(1);
  });
  it('does not publish late search results after the search sheet closes', async () => {
    const controller = module.createProjectsController(), late = deferred(); handle = () => late.promise;
    const work = controller.search('old'); controller.cancelSearch(); late.resolve({ data: [row('late')], cursor: {} }); await work;
    expect(controller.searchResults()).toEqual([]); expect(controller.searching()).toBe(false);
  });
  it('gates the branch entry on real repository authority and preserves unknown on probe failure', async () => {
    const controller = module.createProjectsController(), project = { id: 'p', name: 'Repo', path: '/repo' };
    handle = () => ({ isGitRepository: true }); expect(await controller.loadRepository(project)).toBe(true);
    expect(request).toHaveBeenLastCalledWith('/api/git/check?directory=%2Frepo');
    handle = () => ({ isGitRepository: false }); expect(await controller.loadRepository(project)).toBe(false);
    handle = () => { throw new Error('probe unavailable'); }; expect(await controller.loadRepository(project)).toBeUndefined(); expect(controller.error()).toContain('probe unavailable');
  });
  it('applies live yuri:session-metadata and session.renamed events for smart-title shimmer without waiting for session-index', async () => {
    const controller = module.createProjectsController(); await controller.refresh();
    const deadline = Date.now() + 30_000;
    emit({ key: 'global', data: JSON.stringify({ type: 'yuri:session-metadata', properties: { sessionID: 'head', metadata: { yuri: { titleRefresh: { isGenerating: true, generationExpiresAt: deadline } } } } }) });
    expect(textMotionModel.readSessionTitleGeneration(controller.sessions()[0]?.metadata)).toEqual({ active: true, expiresAt: deadline });
    emit({ key: 'global', data: JSON.stringify({ type: 'session.renamed', properties: { sessionID: 'head', title: 'AI 摘要标题' } }) });
    emit({ key: 'global', data: JSON.stringify({ type: 'yuri:session-metadata', properties: { sessionID: 'head', metadata: { yuri: { titleRefresh: {} } } } }) });
    expect(controller.sessions()[0]?.title).toBe('AI 摘要标题');
    expect(textMotionModel.readSessionTitleGeneration(controller.sessions()[0]?.metadata)).toEqual({ active: false, expiresAt: 0 });
  });
  it.each([200, 215, undefined])('keeps a running task below its drop target through activity updates (start %s)', async start => {
    const run = (at?: number) => {
      work = { ...emptySessionWork, authoritative: true, running: new Set(['run']), executing: new Set(['run']), executionStartedAt: new Map(at === undefined ? [] : [['run', at]]) };
    };
    run(start);
    const controller = module.createProjectsController(() => true, true);
    const update = (updated: number) => app.sessions.set([
      { id: 'run', title: 'Running', directory: '/repo', updated },
      { id: 'other', title: 'Other', directory: '/repo', updated: 100 },
    ]);
    update(210);
    handle = (_, method, body) => {
      const input = body as { order: string[]; activity: Record<string, number> };
      return method === 'POST' ? { revision: 1, sessionOrderByScope: { __tasks__: input.order }, sessionOrderActivityByScope: { __tasks__: input.activity } }
        : { revision: 0, sessionOrderByScope: {}, sessionOrderActivityByScope: {} };
    };
    const ids = () => module.orderedProjectSessions(controller.sessions(), '__tasks__', controller.order(), [], controller.taskActivity).map(r => r.id);
    await controller.reorder('__tasks__', 'run', 'other', ['run', 'other']);
    expect(ids()).toEqual(['other', 'run']);
    update(220);
    expect(ids()).toEqual(['other', 'run']);
    work = { ...emptySessionWork, authoritative: true };
    effects.forEach(effect => effect());
    expect(ids()).toEqual(['run', 'other']);
    run(300);
    update(310);
    expect(ids()).toEqual(['run', 'other']);
  });
  it('persists __tasks__ reorder, applies optimistic order with rollback on failure, and syncs live on yuri:session-order-changed', async () => {
    const controller = module.createProjectsController();
    app.sessions.set([
      { id: 't1', title: 'Task 1', directory: '/repo', updated: 300 },
      { id: 't2', title: 'Task 2', directory: '/repo', updated: 200 },
      { id: 't3', title: 'Task 3', directory: '/other', updated: 100 },
    ]);
    let snapshot = { revision: 1, sessionOrderByScope: {} as Record<string, string[]>, sessionOrderActivityByScope: {} as Record<string, Record<string, number>> };
    const gate = deferred();
    handle = (_path, method, body) => {
      if (method === 'POST') {
        const input = body as { scopeKey: string; order: string[]; activity: Record<string, number> };
        snapshot = {
          revision: snapshot.revision + 1,
          sessionOrderByScope: { ...snapshot.sessionOrderByScope, [input.scopeKey]: input.order },
          sessionOrderActivityByScope: { ...snapshot.sessionOrderActivityByScope, [input.scopeKey]: input.activity },
        };
        return snapshot;
      }
      return gate.promise;
    };
    const pendingReorder = controller.reorder('__tasks__', 't3', 't1', ['t1', 't2', 't3']);
    // Optimistic order takes effect before the network round-trip completes.
    expect(controller.order()?.sessionOrderByScope.__tasks__).toEqual(['t3', 't1', 't2']);
    gate.resolve(snapshot);
    await pendingReorder;
    expect(request).toHaveBeenLastCalledWith('/api/session-folders/order', 'POST', {
      scopeKey: '__tasks__',
      order: ['t3', 't1', 't2'],
      activity: { t1: 300, t2: 200, t3: 100 },
      onlyIfAbsent: false,
    });
    expect(controller.order()?.revision).toBe(2);

    // Failed write rolls back to the last confirmed snapshot.
    handle = (_path, method) => { if (method === 'POST') throw new Error('disk full'); return snapshot; };
    await controller.reorder('__tasks__', 't2', 't3', ['t3', 't1', 't2']);
    expect(controller.order()?.sessionOrderByScope.__tasks__).toEqual(['t3', 't1', 't2']);

    // Remote/PC reorder event triggers immediate reload and applies the updated __tasks__ order.
    snapshot = {
      revision: 3,
      sessionOrderByScope: { __tasks__: ['t2', 't3', 't1'] },
      sessionOrderActivityByScope: { __tasks__: { t1: 300, t2: 200, t3: 100 } },
    };
    handle = () => snapshot;
    emit({ key: 'global', data: JSON.stringify({ type: 'yuri:session-order-changed', properties: { occurredAt: 999 } }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.order()?.revision).toBe(3);
    expect(module.orderedProjectSessions(controller.sessions(), '__tasks__', controller.order(), []).map(r => r.id)).toEqual(['t2', 't3', 't1']);
  });

  it('persists mixed local and remote reorder in __pinned__ and __tasks__ scopes and promotes the remote project', async () => {
    const controller = module.createProjectsController();
    app.sessions.set([
      { id: 'loc-pin', title: 'Local Pin', directory: '/repo', updated: 300 },
      { id: 'loc-task', title: 'Local Task', directory: '/repo', updated: 250 },
    ]);
    controller.pins.set(['loc-pin']);
    const remotePinId = 'host-a::/srv/agent::rem-pin';
    const remoteTaskId = 'host-a::/srv/agent::rem-task';
    let snapshot = { revision: 1, sessionOrderByScope: {} as Record<string, string[]>, sessionOrderActivityByScope: {} as Record<string, Record<string, number>> };
    handle = (path, method, body) => {
      if (path === '/api/session-folders/order' && method === 'POST') {
        const input = body as { scopeKey: string; order: string[]; activity: Record<string, number> };
        snapshot = {
          revision: snapshot.revision + 1,
          sessionOrderByScope: { ...snapshot.sessionOrderByScope, [input.scopeKey]: input.order },
          sessionOrderActivityByScope: { ...snapshot.sessionOrderActivityByScope, [input.scopeKey]: input.activity },
        };
        return snapshot;
      }
      if (path === '/api/config/settings' && method === 'PUT') return { ok: true };
      return snapshot;
    };

    await controller.reorder(
      '__pinned__',
      remotePinId,
      'loc-pin',
      ['loc-pin', remotePinId],
      undefined,
      [{ id: remotePinId, activity: 200, projectId: 'remote-proj-1' }],
    );
    expect(controller.order()?.sessionOrderByScope.__pinned__).toEqual([remotePinId, 'loc-pin']);
    expect(request).toHaveBeenCalledWith('/api/session-folders/order', 'POST', {
      scopeKey: '__pinned__',
      order: [remotePinId, 'loc-pin'],
      activity: { 'loc-pin': 300, [remotePinId]: 200 },
      onlyIfAbsent: false,
    });
    expect(request).toHaveBeenCalledWith('/api/config/settings', 'PUT', {
      promoteProjects: { activity: { 'remote-proj-1': expect.any(Number) } },
    });

    await controller.reorder(
      '__tasks__',
      remoteTaskId,
      'loc-task',
      ['loc-task', remoteTaskId],
      undefined,
      [{ id: remoteTaskId, activity: 150, projectId: 'remote-proj-2' }],
    );
    expect(controller.order()?.sessionOrderByScope.__tasks__).toEqual([remoteTaskId, 'loc-task']);
    expect(request).toHaveBeenCalledWith('/api/session-folders/order', 'POST', {
      scopeKey: '__tasks__',
      order: [remoteTaskId, 'loc-task'],
      activity: { 'loc-task': 250, [remoteTaskId]: 150 },
      onlyIfAbsent: false,
    });
    expect(request).toHaveBeenCalledWith('/api/config/settings', 'PUT', {
      promoteProjects: { activity: { 'remote-proj-2': expect.any(Number) } },
    });
  });

  it('adopts new PC sessions and activity order on healthy worktree directories when an unrelated directory failed during sync', async () => {
    const controller = module.createProjectsController(() => true, true);
    const normal = handle;
    const sync = { active: false, completed: 1, total: 2, completedDirectories: ['/repo'], pendingDirectories: [], failedDirectories: ['/deleted-project'] };
    let snapshot: unknown = {
      available: true,
      partial: true,
      sync,
      directories: [
        { directory: '/repo/wt-a', partial: false, sessions: [{ ...row('old', '/repo/wt-a'), time: { updated: 100 } }] },
        { directory: '/deleted-project', partial: true, sessions: [row('keep-broken', '/deleted-project')] },
      ],
    };
    handle = path => path === '/api/yuri/session-index' ? snapshot : normal(path);
    await controller.refresh();
    expect(controller.byDirectory().get('/repo/wt-a')?.map(r => r.id)).toEqual(['old']);

    snapshot = {
      available: true,
      partial: true,
      sync,
      directories: [
        {
          directory: '/repo/wt-a',
          partial: false,
          sessions: [
            { ...row('pc-new-1', '/repo/wt-a'), time: { updated: 300 } },
            { ...row('old', '/repo/wt-a'), time: { updated: 100 }, metadata: { yuri: { titleRefresh: { activityUpdatedAt: 400 } } } },
          ],
        },
        { directory: '/deleted-project', partial: true, sessions: [row('unlisted-broken', '/deleted-project')] },
      ],
    };
    await controller.refresh();
    expect(controller.byDirectory().get('/repo/wt-a')?.map(r => r.id)).toEqual(['old', 'pc-new-1']);
    expect(controller.buckets()['/repo/wt-a']?.indexed?.has('pc-new-1')).toBe(true);
    expect(controller.byDirectory().get('/deleted-project')?.map(r => r.id)).toEqual(['keep-broken']);
  });

  it('updates ProjectSession.activity on live session.updated and metadata events so ordering reflects PC updates immediately', async () => {
    const controller = module.createProjectsController(() => true, true);
    const normal = handle;
    handle = path => path === '/api/yuri/session-index'
      ? {
          available: true,
          directories: [{
            directory: '/repo',
            sessions: [
              { ...row('newer', '/repo'), time: { updated: 200 } },
              { ...row('older', '/repo'), time: { updated: 100 } },
            ],
          }],
        }
      : normal(path);
    await controller.refresh();
    expect(controller.byDirectory().get('/repo')?.map(r => r.id)).toEqual(['newer', 'older']);

    emit({
      key: 'global',
      data: JSON.stringify({
        type: 'yuri:session-metadata',
        properties: { sessionID: 'older', metadata: { yuri: { titleRefresh: { activityUpdatedAt: 500 } } } },
      }),
    });
    expect(controller.byDirectory().get('/repo')?.map(r => r.id)).toEqual(['older', 'newer']);

    emit({
      key: 'global',
      data: JSON.stringify({
        type: 'session.updated',
        properties: { info: { id: 'newer', title: 'Newer updated', time: { updated: 700 } } },
      }),
    });
    expect(controller.byDirectory().get('/repo')?.map(r => r.id)).toEqual(['newer', 'older']);
    expect(controller.sessions().find(r => r.id === 'newer')?.activity).toBe(700);
  });

  it('adopts activity-only bumps on pending/failed directories in refreshRows without dropping prior membership', async () => {
    const controller = module.createProjectsController(() => true, true);
    const normal = handle;
    let snapshot: unknown = {
      available: true,
      directories: [{
        directory: '/repo',
        sessions: [
          { ...row('s1', '/repo'), time: { updated: 200 } },
          { ...row('s2', '/repo'), time: { updated: 100 } },
        ],
      }],
    };
    handle = path => path === '/api/yuri/session-index' ? snapshot : normal(path);
    await controller.refresh();
    expect(controller.byDirectory().get('/repo')?.map(r => r.id)).toEqual(['s1', 's2']);

    snapshot = {
      available: true,
      sync: { active: true, pendingDirectories: ['/repo'] },
      directories: [{
        directory: '/repo',
        sessions: [
          { ...row('s2', '/repo'), time: { updated: 100 }, metadata: { yuri: { titleRefresh: { activityUpdatedAt: 500 } } } },
          { ...row('s1', '/repo'), time: { updated: 200 } },
        ],
      }],
    };
    await controller.refresh();
    expect(controller.byDirectory().get('/repo')?.map(r => r.id)).toEqual(['s2', 's1']);
  });

  it('does not let stale buckets overwrite fresher app.sessions() and adopts authoritative root sessionIndexSnapshot into buckets/indexed', async () => {
    const controller = module.createProjectsController(() => true, true);
    const normal = handle;
    handle = path => path === '/api/yuri/session-index'
      ? {
          available: true,
          directories: [{
            directory: '/repo',
            sessions: [
              { ...row('s1', '/repo'), time: { updated: 200 } },
              { ...row('s2', '/repo'), time: { updated: 100 } },
            ],
          }],
        }
      : normal(path);
    await controller.refresh();
    expect(controller.byDirectory().get('/repo')?.map(r => r.id)).toEqual(['s1', 's2']);

    // Even before controller.refresh runs again, fresher app.sessions() must win over stale bucket rows.
    app.sessions.set([
      { id: 's2', title: 's2 bumped', directory: '/repo', updated: 100, metadata: { yuri: { titleRefresh: { activityUpdatedAt: 600 } } } },
      { id: 's1', title: 's1', directory: '/repo', updated: 200 },
    ]);
    expect(controller.byDirectory().get('/repo')?.map(r => r.id)).toEqual(['s2', 's1']);

    // When state.ts publishes a fresh authoritative /api/yuri/session-index snapshot, controller adopts it into buckets & indexed without needing manual pull-to-refresh.
    sessionIndexSnapshot.set({
      seq: 1,
      hostID: 'fixture-host',
      generation,
      payload: {
        available: true,
        pinnedSessionIds: ['pc-pinned'],
        directories: [{
          directory: '/repo',
          partial: false,
          sessions: [
            { ...row('pc-new', '/repo'), time: { updated: 700 } },
            { ...row('pc-pinned', '/repo'), time: { updated: 650 } },
            { ...row('s2', '/repo'), time: { updated: 100 }, metadata: { yuri: { titleRefresh: { activityUpdatedAt: 600 } } } },
            { ...row('s1', '/repo'), time: { updated: 200 } },
          ],
        }],
      },
    });
    effects.forEach(work => work());
    expect(controller.byDirectory().get('/repo')?.map(r => r.id)).toEqual(['pc-pinned', 'pc-new', 's2', 's1']);
    expect(controller.buckets()['/repo']?.indexed?.has('pc-new')).toBe(true);
    expect(controller.pins()).toEqual(['pc-pinned']);
  });

  it('evicts moved sessions from old loaded buckets and uses activity as head/tail boundary', async () => {
    const controller = module.createProjectsController(() => true, true);
    const normal = handle;
    handle = path => {
      if (path.startsWith('/api/session?')) {
        return {
          data: [
            { ...row('s-top', '/repo-a'), time: { updated: 300 } },
            { ...row('s-moved', '/repo-a'), time: { updated: 250 } },
            { ...row('s-old-bumped', '/repo-a'), time: { updated: 50 } },
            { ...row('s-tail', '/repo-a'), time: { updated: 150 } },
          ],
          cursor: { next: 'page-2' },
        };
      }
      if (path === '/api/yuri/session-index') {
        return {
          available: true,
          directories: [
            {
              directory: '/repo-a',
              hasMore: true,
              sessions: [
                { ...row('s-old-bumped', '/repo-a'), time: { updated: 50 }, metadata: { yuri: { titleRefresh: { activityUpdatedAt: 500 } } } },
                { ...row('s-top', '/repo-a'), time: { updated: 300 } },
              ],
            },
            {
              directory: '/repo-b',
              hasMore: false,
              sessions: [{ ...row('s-moved', '/repo-b'), time: { updated: 400 } }],
            },
          ],
        };
      }
      return normal(path);
    };
    await controller.loadDirectory('/repo-a', true);
    expect(controller.byDirectory().get('/repo-a')?.map(r => r.id)).toContain('s-moved');

    await controller.refresh();
    expect(controller.byDirectory().get('/repo-a')?.map(r => r.id)).toEqual(['s-old-bumped', 's-top', 's-tail']);
    expect(controller.byDirectory().get('/repo-b')?.map(r => r.id)).toEqual(['s-moved']);
  });

  it('invalidates and refreshes on yuri:event-stream-ready, yuri:session-work-ready, and wrapped session.created/moved/deleted events', async () => {
    const controller = module.createProjectsController(() => true, true);
    const countIndexReads = () => request.mock.calls.filter(([path]) => path === '/api/yuri/session-index').length;
    await controller.refresh(false);
    expect(countIndexReads()).toBe(1);

    emit({ key: 'global', data: JSON.stringify({ type: 'yuri:session-work', properties: { type: 'session.created', directory: '/repo', properties: { info: { id: 'created-on-pc' } } } }) });
    await vi.advanceTimersByTimeAsync(150);
    expect(countIndexReads()).toBe(2);

    emit({ key: 'global', data: JSON.stringify({ type: 'yuri:session-work-ready', properties: {} }) });
    await vi.advanceTimersByTimeAsync(150);
    expect(countIndexReads()).toBe(3);
  });

  it('automatically recovers after a transient foreground refresh failure once online returns', async () => {
    app.online.set(false);
    const controller = module.createProjectsController(() => true, true);
    const normal = handle;
    let offline = true;
    handle = path => {
      if (offline) throw new Error('relay reconnecting');
      if (path === '/api/yuri/session-index') {
        return { available: true, directories: [{ directory: '/repo', sessions: [{ ...row('recovered', '/repo'), time: { updated: 500 } }] }] };
      }
      return normal(path);
    };
    await controller.refresh(false);
    expect(controller.sessions()).toEqual([]);

    offline = false;
    app.online.set(true);
    effects.forEach(work => work());
    await vi.advanceTimersByTimeAsync(50);
    expect(controller.byDirectory().get('/repo')?.map(r => r.id)).toEqual(['recovered']);
  });

  it('preserves optional top-level sourceDeviceName in projectsSessionPage without polluting plain local rows', () => {
    const page = module.projectsSessionPage(
      {
        data: [
          { ...row('s-swarm'), sourceDeviceName: '  Mac Studio  ' },
          { ...row('s-local'), title: 'From @NotADevice local chat' },
        ],
        cursor: { next: null },
      },
      '/repo',
    );
    expect(page.sessions[0]?.sourceDeviceName).toBe('Mac Studio');
    expect(page.sessions[1]?.sourceDeviceName).toBeUndefined();
    expect('sourceDeviceName' in (page.sessions[1] ?? {})).toBe(false);
  });
});
