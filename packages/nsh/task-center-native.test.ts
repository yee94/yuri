import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { stageIsolatedNshRoot } from './tests/isolated-nsh-fixture.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));

test.each(['macos', 'android'] as const)('task center native interaction and row geometry on %s', platform => {
  const temp = mkdtempSync(path.join(tmpdir(), 'tasks-native-'));
  try {
    const stage = stageIsolatedNshRoot(root, temp);
    const desktop = platform === 'macos';
    writeFileSync(path.join(stage, 'App.tsx'), `
      import { mount, signal, View, Text } from 'nsh';
      import { TaskCenterSurface } from './task-center';
      import { TASK_CENTER_ALL_DEVICES, type TaskCategoryId } from './task-center-ui-core';
      import type { Task } from './task-center-core';
      function Fixture() {
        const common = { revision: 1, sourceInstance: 'a', deviceName: 'Laptop', updatedAt: Date.now() };
        const tasks = signal<Task[]>([
          { ...common, id: 'dl', kind: 'client-update', state: 'failed', actions: ['retry'], phase: 'downloadFailed' },
          { ...common, id: 'run', kind: 'memory', state: 'running', actions: [], detail: { sessionTitle: 'Testing', retryCount: 2 } },
          { ...common, id: 'idx', kind: 'session-index', state: 'running', actions: [], progress: { completed: 3, total: 4, unit: 'directories' } },
        ]);
        const query = signal(''), device = signal(TASK_CENTER_ALL_DEVICES as string), category = signal<TaskCategoryId>('all');
        const expanded = signal(new Set<string>()), command = signal('');
        return <View class="flex-1"><TaskCenterSurface desktop={${desktop}} tasks={tasks}
          category={category} device={device} query={query} expandedKeys={expanded} isExpanded={key => expanded().has(key)}
          onQueryChange={query.set} onSelectDevice={device.set} onSelectCategory={category.set}
          onToggleRowExpanded={key => expanded.set(new Set([key]))} onCollapseAllDetails={() => expanded.set(new Set())}
          scrollTop={() => 0} onScrollTopChange={() => {}} onClearFilters={() => query.set('')} onClose={() => {}}
          onCommand={(task, action) => {
            command.set(task.id + '-' + action);
            tasks.set(tasks().map(row => row.id !== task.id ? row : { ...row, state: 'running', revision: 2,
              phase: 'downloading', actions: [], progress: { completed: 41, total: 100, unit: 'percent' } }));
          }} />
          <Text>{command()}</Text></View>;
      }
      mount(Fixture);
    `);
    writeFileSync(path.join(stage, 'center.test.tsx'), `
      import { expect, open, test } from 'nsh/test';
      test('center', async () => {
        const app = await open('./App.tsx', { platform: '${platform}', width: ${desktop ? 1080 : 390}, height: 844 });
        try {
          await app.waitFor('id:task-center-row-run');
          const first = app.layout('id:task-center-row-dl');
          const second = app.layout('id:task-center-row-run');
          expect(Math.abs(first.height - second.height)).toBeLessThan(1);
          expect(Math.abs(first.height - ${desktop ? 72 : 92})).toBeLessThan(1);
          await app.press('id:task-center-row-toggle-run');
          await app.waitFor('id:task-center-detail-run');
          await app.press('id:task-center-retry-dl');
          await app.waitFor('text:dl-retry');
          await app.waitFor('text:41%');
          await app.waitFor('id:task-center-retry-dl', { state: 'gone' });
          await app.type('id:task-center-search', 'Testing');
          await app.waitFor('id:task-center-row-dl', { state: 'gone' });
          await app.waitFor('id:task-center-row-run');
          await app.press('id:task-center-search-clear');
          await app.waitFor('id:task-center-row-dl');
          await app.waitFor('text:41%');
        } finally { app.dispose(); }
      });
    `);
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'center.test.tsx'], { cwd: stage, encoding: 'utf8', timeout: 40000 });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}, 50000);
