import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { taskCenterMessages } from '../ui/src/lib/i18n/messages/task-center';
import { KNOWN_TASK_PHASES } from './task-center-core';
import {
  TASK_CENTER_ALL_DEVICES,
  TASK_CENTER_CATEGORIES,
  TASK_CENTER_ROW_HEIGHT_NARROW,
  TASK_CENTER_ROW_HEIGHT_WIDE,
  buildTaskCenterFlatRows,
  buildTaskDetailFields,
  collectTaskDevices,
  createTaskCenterViewModel,
  createTaskLeafDistributor,
  filterTasks,
  findTaskFlatRowIndex,
  groupTasksByDay,
  measureTaskPercent,
  reconcileTaskCenterFlatRows,
  resolveTaskCenterColors,
  resolveTaskEndPresentation,
  resolveTaskPhaseKey,
  resolveTaskStatusLine,
  resolveTaskTriggerState,
  selectQuickTasks,
  shouldShowProgressBar,
  shouldSuppressSidebarUpdateButton,
  taskKey,
  type TaskCenterTask,
} from './task-center-ui-core';

const root = path.dirname(fileURLToPath(import.meta.url));
const NOW = new Date(2027, 0, 2, 14, 30, 0).getTime();
const YESTERDAY = new Date(2027, 0, 1, 18, 50, 0).getTime();

function makeTask(overrides: Partial<TaskCenterTask> & { id: string; kind: TaskCenterTask['kind'] }): TaskCenterTask {
  return {
    sourceInstance: 'local',
    state: 'running',
    updatedAt: NOW - 60_000,
    revision: 1,
    actions: [],
    ...overrides,
  };
}

const zhDict = taskCenterMessages['zh-CN'];
const zhT = (key: keyof typeof zhDict, params: Record<string, string | number> = {}) =>
  zhDict[key].replace(/\{(\w+)\}/g, (whole, name: string) => String(params[name] ?? whole));

describe('task-center i18n completeness', () => {
  it('provides non-empty localized translations across all 10 locales without English placeholders', () => {
    const locales = Object.keys(taskCenterMessages) as Array<keyof typeof taskCenterMessages>;
    expect(locales).toEqual(['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'pl', 'pt-BR', 'uk']);
    const enKeys = Object.keys(taskCenterMessages.en) as Array<keyof typeof taskCenterMessages.en>;
    expect(enKeys.length).toBeGreaterThan(80);
    for (const loc of locales) {
      const dict = taskCenterMessages[loc];
      expect(Object.keys(dict)).toEqual(enKeys);
      for (const key of enKeys) {
        expect(dict[key].trim().length).toBeGreaterThan(0);
      }
      if (loc !== 'en') {
        expect(dict['taskCenter.title']).not.toBe(taskCenterMessages.en['taskCenter.title']);
        expect(dict['taskCenter.quickTitle']).not.toBe(taskCenterMessages.en['taskCenter.quickTitle']);
        expect(dict['taskCenter.action.retry']).not.toBe(taskCenterMessages.en['taskCenter.action.retry']);
      }
    }
  });
});

describe('task-center trigger state & duplicate update button avoidance', () => {
  it('hides entry when idle and closed, shows done checkmark when idle and open', () => {
    const done = makeTask({ id: 'done-1', kind: 'session-index', state: 'completed' });
    expect(resolveTaskTriggerState([], false)).toMatchObject({ visible: false, unfinishedCount: 0 });
    expect(resolveTaskTriggerState([done], false)).toMatchObject({ visible: false, unfinishedCount: 0 });
    expect(resolveTaskTriggerState([done], true)).toMatchObject({ visible: true, mode: 'done', unfinishedCount: 0 });
  });

  it('shows progress ring for a single measured task, count badge for multiple tasks, and alert for failures', () => {
    const dl = makeTask({
      id: 'client-update:0.5.0',
      kind: 'client-update',
      state: 'running',
      progress: { completed: 64, total: 100, unit: 'percent' },
    });
    expect(resolveTaskTriggerState([dl], false)).toEqual({
      visible: true,
      unfinishedCount: 1,
      hasFailed: false,
      mode: 'ring',
      ringPercent: 64,
    });

    const sync = makeTask({ id: 'sync', kind: 'swarm-sync', state: 'running' });
    expect(resolveTaskTriggerState([sync], false)).toEqual({
      visible: true,
      unfinishedCount: 1,
      hasFailed: false,
      mode: 'busy',
      ringPercent: null,
    });

    expect(resolveTaskTriggerState([dl, sync], false)).toEqual({
      visible: true,
      unfinishedCount: 2,
      hasFailed: false,
      mode: 'busy',
      ringPercent: null,
    });

    const failed = makeTask({ id: 'voice:whisper', kind: 'voice-download', state: 'failed', actions: ['retry'] });
    expect(resolveTaskTriggerState([dl, failed], false)).toEqual({
      visible: true,
      unfinishedCount: 2,
      hasFailed: true,
      mode: 'failed',
      ringPercent: null,
    });
  });

  it('suppresses sidebar update button while client-update download or download-failure is owned by task center', () => {
    const downloading = makeTask({ id: 'client-update:1.0', kind: 'client-update', state: 'running', phase: 'downloading' });
    const failed = makeTask({ id: 'client-update:1.0', kind: 'client-update', state: 'failed', phase: 'downloadFailed', actions: ['retry'] });
    const ready = makeTask({ id: 'client-update:1.0', kind: 'client-update', state: 'completed', phase: 'ready' });
    expect(shouldSuppressSidebarUpdateButton([downloading])).toBe(true);
    expect(shouldSuppressSidebarUpdateButton([failed])).toBe(true);
    expect(shouldSuppressSidebarUpdateButton([ready])).toBe(false);
    expect(shouldSuppressSidebarUpdateButton([])).toBe(false);
  });
});

describe('quick popover selection, filters, devices, and day grouping', () => {
  it('limits quick view to 3 items with failures first and reports active overflow count', () => {
    const tasks: TaskCenterTask[] = [
      makeTask({ id: 'r1', kind: 'session-index', state: 'running' }),
      makeTask({ id: 'r2', kind: 'swarm-sync', state: 'running' }),
      makeTask({ id: 'f1', kind: 'client-update', state: 'failed', actions: ['retry'] }),
      makeTask({ id: 'r3', kind: 'memory', state: 'running' }),
      makeTask({ id: 'f2', kind: 'voice-download', state: 'failed', actions: ['retry'] }),
      makeTask({ id: 'c1', kind: 'memory', state: 'completed' }),
    ];
    const quick = selectQuickTasks(tasks);
    expect(quick.items.map(t => t.id)).toEqual(['f1', 'f2', 'r1']);
    expect(quick.activeCount).toBe(5);
    expect(quick.overflowCount).toBe(2);
  });

  it('exposes only the 6 category tabs (no status filter, no batch commands) and shows device tabs only for >1 devices', () => {
    expect(TASK_CENTER_CATEGORIES.map(c => c.id)).toEqual(['all', 'download', 'memory', 'sync', 'index', 'device']);
    const singleHost = [makeTask({ id: '1', kind: 'client-update', sourceInstance: 'local' })];
    expect(collectTaskDevices(singleHost, '本机').length).toBe(2);

    const multiHost = [
      makeTask({ id: '1', kind: 'client-update', sourceInstance: 'local', deviceName: 'Mac mini' }),
      makeTask({ id: '2', kind: 'swarm-sync', sourceInstance: 'peer-1', deviceName: 'MacBook' }),
    ];
    const devices = collectTaskDevices(multiHost, '本机');
    expect(devices.map(d => d.id)).toEqual([TASK_CENTER_ALL_DEVICES, 'Mac mini', 'MacBook']);

    const filtered = filterTasks(multiHost, {
      category: 'sync',
      device: 'MacBook',
      query: 'macbook',
      localLabel: '本机',
      resolveTitle: k => zhT(k),
      resolveCategoryLabel: k => zhT(k),
    });
    expect(filtered.map(t => t.id)).toEqual(['2']);
  });

  it('groups tasks by natural day while preserving intra-day order', () => {
    const tasks = [
      makeTask({ id: 't1', kind: 'client-update', updatedAt: NOW - 10_000 }),
      makeTask({ id: 't2', kind: 'memory', updatedAt: NOW - 20_000 }),
      makeTask({ id: 'y1', kind: 'swarm-sync', state: 'completed', updatedAt: YESTERDAY }),
    ];
    const groups = groupTasksByDay(tasks, NOW, { today: '今天', yesterday: '昨天' });
    expect(groups.map(g => g.label)).toEqual(['今天', '昨天']);
    expect(groups[0].tasks.map(t => t.id)).toEqual(['t1', 't2']);
    expect(groups[1].tasks.map(t => t.id)).toEqual(['y1']);
  });
});

describe('row height, progress bars, trailing status tones/motion, and text-only retry', () => {
  it('enforces uniform main row heights (72px wide / 92px narrow)', () => {
    expect(TASK_CENTER_ROW_HEIGHT_WIDE).toBe(72);
    expect(TASK_CENTER_ROW_HEIGHT_NARROW).toBe(92);
  });

  it('never fabricates percentage when total is missing and never shows progress bar on swarm-sync without total', () => {
    const noTotal = makeTask({
      id: 'idx-1',
      kind: 'session-index',
      state: 'running',
      progress: { completed: 3, unit: 'directories' },
    });
    expect(measureTaskPercent(noTotal)).toBeNull();
    expect(shouldShowProgressBar(noTotal)).toBe(false);

    const withTotal = makeTask({
      id: 'idx-2',
      kind: 'session-index',
      state: 'running',
      progress: { completed: 6, total: 12, unit: 'directories' },
    });
    expect(measureTaskPercent(withTotal)).toBe(50);
    expect(shouldShowProgressBar(withTotal)).toBe(true);

    const sync = makeTask({ id: 'sync-1', kind: 'swarm-sync', state: 'running', detail: { gaps: 240 } });
    expect(measureTaskPercent(sync)).toBeNull();
    expect(shouldShowProgressBar(sync)).toBe(false);
  });

  it('renders trailing text-only retry for retryable failures and distinct status tones & spin durations', () => {
    const retryable = makeTask({ id: 'f1', kind: 'client-update', state: 'failed', actions: ['retry'] });
    expect(resolveTaskEndPresentation(retryable, false)).toEqual({
      kind: 'retry',
      tone: 'failed',
      labelKey: 'taskCenter.action.retry',
    });

    const offlineFailed = makeTask({ id: 'f2', kind: 'voice-download', state: 'unknown', actions: ['retry'] });
    expect(resolveTaskEndPresentation(offlineFailed, false)).toMatchObject({
      kind: 'state',
      tone: 'lost',
      icon: 'cloud-off',
      spinDurationMs: null,
      pauseAction: null,
    });

    const running = makeTask({
      id: 'r1',
      kind: 'client-update',
      state: 'running',
      progress: { completed: 64, total: 100, unit: 'percent' },
    });
    expect(resolveTaskEndPresentation(running, false)).toMatchObject({
      kind: 'state',
      tone: 'working',
      icon: 'loader-4',
      spinDurationMs: 1650,
      textKind: 'state',
    });
    expect(resolveTaskEndPresentation(running, true)).toMatchObject({
      kind: 'state',
      tone: 'working',
      textKind: 'percent',
      percent: 64,
    });

    const syncing = makeTask({ id: 's1', kind: 'swarm-sync', state: 'running' });
    expect(resolveTaskEndPresentation(syncing, false)).toMatchObject({
      kind: 'state',
      tone: 'syncing',
      icon: 'refresh',
      spinDurationMs: 3000,
    });

    const completed = makeTask({ id: 'c1', kind: 'memory', state: 'completed' });
    expect(resolveTaskEndPresentation(completed, false)).toMatchObject({
      kind: 'state',
      tone: 'complete',
      icon: 'checkbox-circle',
      spinDurationMs: null,
    });

    const paused = makeTask({ id: 'p1', kind: 'memory-backfill', state: 'paused', actions: ['resume', 'cancel'] });
    expect(resolveTaskEndPresentation(paused, false)).toMatchObject({
      kind: 'state',
      tone: 'held',
      icon: 'pause',
      spinDurationMs: null,
      pauseAction: 'resume',
    });

    const darkColors = resolveTaskCenterColors(true);
    const lightColors = resolveTaskCenterColors(false);
    expect(darkColors.working).not.toBe(darkColors.syncing);
    expect(darkColors.complete).not.toBe(darkColors.held);
    expect(lightColors.working).not.toBe(darkColors.working);
    // Retry button is an inline text button at rest (no permanent brown pill), with subtle hover fill.
    expect(darkColors.retryBg).toBe('transparent');
    expect(lightColors.retryBg).toBe('transparent');
    expect(darkColors.retryHoverBg).not.toBe('transparent');
    expect(lightColors.retryHoverBg).not.toBe('transparent');
  });
});

describe('known phase translation & single-layer detail fields', () => {
  it('translates every whitelisted KNOWN_TASK_PHASES code and never leaks raw snake_case enum strings', () => {
    for (const phase of KNOWN_TASK_PHASES) {
      expect(resolveTaskPhaseKey(phase)).not.toBeNull();
    }
    expect(resolveTaskPhaseKey('model_dispatched')).toBe('taskCenter.phase.modelDispatched');
    expect(resolveTaskPhaseKey('assigned')).toBe('taskCenter.phase.assigned');
    expect(resolveTaskPhaseKey('verifying_integrity')).toBe('taskCenter.phase.verifyingIntegrity');
    expect(resolveTaskPhaseKey('unregistered_raw_code')).toBeNull();

    const unknownPhaseTask = makeTask({ id: 'm1', kind: 'memory', state: 'running', phase: 'some_unknown_phase' });
    const line = resolveTaskStatusLine(unknownPhaseTask, {
      t: zhT,
      localLabel: '本机',
      nowMs: NOW,
    });
    expect(line.text).not.toContain('some_unknown_phase');
    expect(line.text).toBe('进行中');
  });

  it('builds single-layer detail fields strictly from present optional fields and omits details when offline or empty', () => {
    const simple = makeTask({ id: 'dl1', kind: 'client-update', state: 'running' });
    expect(buildTaskDetailFields(simple, { t: zhT, nowMs: NOW })).toEqual([]);

    const memory = makeTask({
      id: 'm1',
      kind: 'memory',
      state: 'running',
      phase: 'model_dispatched',
      detail: { sid: 's1', sessionTitle: '侧栏任务交互', modelID: 'gpt-5-mini', retryCount: 1 },
    });
    expect(buildTaskDetailFields(memory, { t: zhT, nowMs: NOW }).map(f => f.label)).toEqual([
      '来源会话',
      '模型',
      '重试次数',
      '最近更新',
    ]);

    const sync = makeTask({
      id: 's1',
      kind: 'swarm-sync',
      state: 'running',
      detail: { syncedScopes: 1, totalScopes: 2, mirrorReady: false, missingSources: ['Mac mini'] },
    });
    expect(buildTaskDetailFields(sync, { t: zhT, nowMs: NOW })).toEqual([
      { label: '已同步分区', value: '1 / 2 个已知分区' },
      { label: '镜像', value: '未就绪' },
      { label: '不可用来源', value: 'Mac mini' },
    ]);

    const offline = makeTask({
      id: 's2',
      kind: 'swarm-sync',
      state: 'unknown',
      detail: { syncedScopes: 1, totalScopes: 2, mirrorReady: false },
    });
    expect(buildTaskDetailFields(offline, { t: zhT, nowMs: NOW })).toEqual([]);
  });
});

describe('view model interactions (zoom memory, view-all reset, escape hierarchy, identity reset)', () => {
  it('explains sync recovery and identifies the device where retry is available', () => {
    const line = (phase: string, actions: ('retry')[] = []) => resolveTaskStatusLine(makeTask({
      kind: 'swarm-sync', phase, state: phase === 'retry_wait' ? 'running' : 'failed', deviceName: 'Mini', actions,
    }), { t: zhT, localLabel: '本机', nowMs: NOW });
    expect(line('retry_wait')).toEqual({ text: '连接中断，恢复后自动同步', isError: false });
    expect(line('failed', ['retry']).text).toBe('部分数据未同步，请重试');
    expect(line('failed').text).toBe('部分数据未同步，请在 Mini 上检查同步状态');
  });

  it('preserves filters on expand(), clears filters on expandAll(), unfolds target on expandTask(), and shrinks on Escape', () => {
    const vm = createTaskCenterViewModel();
    const taskA = makeTask({ id: 'a', kind: 'memory', detail: { sessionTitle: 'A' } });
    const taskB = makeTask({ id: 'b', kind: 'swarm-sync', detail: { mirrorReady: true } });

    vm.openQuick();
    expect(vm.mode()).toBe('quick');

    vm.expand();
    expect(vm.mode()).toBe('expanded');
    vm.setCategory('memory');
    vm.setDevice('MacBook');
    vm.setQuery('foo');
    vm.setScrollTop(180);

    // Escape shrinks from expanded back to quick, preserving filter state & scrollTop.
    expect(vm.handleEscape()).toBe(true);
    expect(vm.mode()).toBe('quick');
    vm.expand();
    expect(vm.category()).toBe('memory');
    expect(vm.device()).toBe('MacBook');
    expect(vm.query()).toBe('foo');
    expect(vm.scrollTop()).toBe(180);

    // "View all tasks" resets filters and scrollTop.
    vm.expandAll();
    expect(vm.mode()).toBe('expanded');
    expect(vm.category()).toBe('all');
    expect(vm.device()).toBe(TASK_CENTER_ALL_DEVICES);
    expect(vm.query()).toBe('');
    expect(vm.scrollTop()).toBe(0);

    // Clicking a task title unfolds it and clears filters if hidden.
    vm.setCategory('memory');
    vm.expandTask(taskB, [taskA], true);
    expect(vm.category()).toBe('all');
    expect(vm.isExpanded(taskKey(taskB))).toBe(true);

    // Identity switch resets all view state.
    vm.resetForIdentity();
    expect(vm.mode()).toBe('closed');
    expect(vm.expandedKeys().size).toBe(0);
    expect(vm.category()).toBe('all');
  });

  it('locates off-screen and non-expandable tasks once on expandTask without re-scrolling on progress ticks', () => {
    const vm = createTaskCenterViewModel();
    const tasks: TaskCenterTask[] = Array.from({ length: 60 }, (_, idx) =>
      makeTask({
        id: `task-${idx}`,
        kind: idx === 45 ? 'client-update' : 'memory',
        updatedAt: idx < 30 ? NOW - idx * 1000 : YESTERDAY - idx * 1000,
        progress: idx === 45 ? { completed: 20, total: 100, unit: 'percent' } : undefined,
      }),
    );
    const offscreenNonExpandable = tasks[45]!;
    const groups = groupTasksByDay(tasks, NOW, { today: '今天', yesterday: '昨天' });
    const rows = buildTaskCenterFlatRows(groups);

    // Off-screen non-expandable task still emits pendingFocus and resolves exact virtual List index.
    vm.expandTask(offscreenNonExpandable, tasks, false);
    const pending = vm.pendingFocus();
    expect(pending).not.toBeNull();
    expect(pending!.key).toBe(taskKey(offscreenNonExpandable));
    expect(vm.isExpanded(taskKey(offscreenNonExpandable))).toBe(false);
    // Today header + 30 today rows + Yesterday header + 15 yesterday rows = index 47
    expect(findTaskFlatRowIndex(rows, pending!.key)).toBe(47);

    // Consuming once clears pendingFocus so subsequent progress updates never re-trigger scrolling.
    vm.consumePendingFocus(pending!.nonce);
    expect(vm.pendingFocus()).toBeNull();

    const updatedTasks = tasks.map((item, idx) =>
      idx === 45 ? { ...item, progress: { completed: 65, total: 100, unit: 'percent' as const }, revision: 2 } : item,
    );
    const nextRows = reconcileTaskCenterFlatRows(
      rows,
      buildTaskCenterFlatRows(groupTasksByDay(updatedTasks, NOW, { today: '今天', yesterday: '昨天' })),
    );
    expect(nextRows).toBe(rows);
    expect(vm.pendingFocus()).toBeNull();
  });

  it('notifies only the mutated task leaf across a 200-task list on progress updates', () => {
    const tasks: TaskCenterTask[] = Array.from({ length: 200 }, (_, idx) =>
      makeTask({
        id: `t-${idx}`,
        kind: 'client-update',
        progress: { completed: idx % 100, total: 100, unit: 'percent' },
      }),
    );
    const dist = createTaskLeafDistributor();
    dist.sync(tasks);

    let fired = 0;
    const unsubs = tasks.map(item => dist.subscribe(taskKey(item), () => { fired += 1; }));

    // Mutate only 1 out of 200 tasks while keeping the other 199 object references stable.
    const next = tasks.slice();
    next[123] = { ...next[123]!, progress: { completed: 88, total: 100, unit: 'percent' }, revision: 9 };
    const notifications = dist.sync(next);
    expect(notifications).toBe(1);
    expect(fired).toBe(1);

    // Repeated no-op sync sends zero notifications.
    expect(dist.sync(next)).toBe(0);
    for (const unsub of unsubs) unsub();
  });
});

describe('real mount wiring contract', () => {
  it('mounts Task Center into DesktopSidebarFooter, WideSidebarFooter, and mobile ProjectsHome with virtualized List and lazy sheets', () => {
    const taskCenterSrc = readFileSync(path.join(root, 'task-center.tsx'), 'utf8');
    const desktopSidebarSrc = readFileSync(path.join(root, 'desktop-sidebar.tsx'), 'utf8');
    const wideSidebarSrc = readFileSync(path.join(root, 'wide-sidebar.tsx'), 'utf8');
    const projectsSrc = readFileSync(path.join(root, 'projects.tsx'), 'utf8');
    const applicationSrc = readFileSync(path.join(root, 'application.tsx'), 'utf8');

    expect(taskCenterSrc).toContain("from './task-center-host'");
    expect(taskCenterSrc).toContain('createTaskCenterHost(');
    expect(taskCenterSrc).toContain('<List');
    expect(taskCenterSrc).toContain('scrollToIndex(');
    expect(taskCenterSrc).toContain('createTaskLeafDistributor()');
    expect(taskCenterSrc).toContain("view.mode() === 'quick'");
    expect(taskCenterSrc).toContain("view.mode() !== 'closed'");
    expect(desktopSidebarSrc).toContain('DesktopSidebarTaskCenterEntry');
    expect(wideSidebarSrc).toContain('WideSidebarTaskCenterEntry');
    expect(projectsSrc).toContain('props.footerSlot?.()');
    expect(applicationSrc).toContain('MobileProjectsTaskCenterBar');
  });
});
