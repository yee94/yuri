import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { projectsFrom } from './model';
import { withProjectsNativeFixture } from './tests/projects-native-runner.js';

test('project projection retains configured task mark without changing its directory identity', () => {
  expect(projectsFrom({ data: { projects: [{ id: 'demo', path: '/demo', paths: ['/other'], label: 'Demo', icon: 'rocket', color: 'keyword' }] } }))
    .toEqual([{ id: 'demo', path: '/demo', paths: ['/other'], label: 'Demo', name: 'Demo', icon: 'rocket', color: 'keyword' }]);
});

test('task empty art and CTA are reachable; More groups actions and signals the close lifecycle', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  withProjectsNativeFixture(directory, 'home', fixture => {
    writeFileSync(path.join(fixture.directory, fixture.entry), `
import { mount, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { ProjectsRowMenu, ProjectsTasksEmpty, rowMenuContentHeight } from ${JSON.stringify(path.join(directory, 'projects-task-presentation'))};
const items = [
  { id: 'pin', icon: 'pushpin', labelKey: 'sessions.sidebar.session.menu.pin', onClick() {} },
  { id: 'rename', icon: 'pencil-ai', labelKey: 'sessions.sidebar.session.menu.rename', disabled: true, onClick() {} },
  { id: 'delete', icon: 'delete-bin', labelKey: 'sessions.sidebar.bulkActions.delete', separated: true, destructive: true, onClick() {} },
] as const;
mount(() => {
  const requested = signal(false), open = signal(false), action = signal(''), closed = signal(false);
  return <View class="flex-1">
    <ProjectsTasksEmpty onNewSession={() => requested.set(true)} disabled={requested()} />
    <If when={requested()}><Text>Draft request handed off</Text></If>
    <Button testID="open-task-fixture-menu" onPress={() => { action.set(''); closed.set(false); open.set(true); }}><Text>More</Text></Button>
    <ProjectsRowMenu open={open()} title="Fixture task title" items={items} contentHeight={rowMenuContentHeight(items)}
      onDismiss={() => open.set(false)} onPick={item => { action.set(item.id); open.set(false); }} onClose={() => closed.set(true)} />
    <If when={closed()}><Text>{'Dismissed: ' + action()}</Text></If>
  </View>;
});
`);
    const steps = [
      'await app.waitFor("id:projects-task-all-done-artwork");',
      'await app.press("id:projects-task-new-session"); await app.waitFor("text:Draft request handed off");',
      'expect(app.enabled("id:projects-task-new-session")).toBe(false);',
      'await app.press("id:open-task-fixture-menu"); await app.waitFor("text:Fixture task title");',
      'await app.waitFor("id:projects-task-actions-standard"); await app.waitFor("id:projects-task-actions-separated");',
      'expect(app.enabled("id:projects-task-option-rename")).toBe(false);',
      'await app.press("id:projects-task-options-close"); await app.waitFor("text:Dismissed: ");',
      'await app.press("id:open-task-fixture-menu"); await app.press("id:projects-task-option-delete");',
      'await app.waitFor("text:Dismissed: delete");',
    ].join('\n');
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--trace'], { cwd: fixture.directory, input: steps, encoding: 'utf8', timeout: 45000 });
    expect(result.error).toBeUndefined();
    const output = result.stdout + result.stderr;
    expect(result.status, output.slice(-8000)).toBe(0);
    const pin = /ViewProps \{ id: (\d+),.*test_id: Some\("projects-task-option-pin"\)/.exec(output)?.[1];
    expect(pin).toBeDefined();
    expect(output).toMatch(new RegExp(`Frame \\{ id: ${pin}, x: [\\d.]+, y: [\\d.]+, w: [\\d.]+, h: 56(?:\\.0+)?[, ]`));
  });
}, 60000);

test('task swipe rail uses muted read and the Web solid-destructive token, not inverse or status colors', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  withProjectsNativeFixture(directory, 'home', fixture => {
    writeFileSync(path.join(fixture.directory, fixture.entry), `
import { mount, signal, View } from 'nsh';
import { ProjectsTaskCard } from ${JSON.stringify(path.join(directory, 'projects-task-card'))};
mount(() => {
  const revealed = signal<string | null>(null);
  return <View class="flex-1 bg-background">
    <View testID="surface-muted-reference" class="bg-muted" style={{ height: 6 }} />
    <View testID="status-error-reference" class="bg-destructive" style={{ height: 6 }} />
    <ProjectsTaskCard id="color" identity="color" title="Colors" activity="" indicator="idle" current unread={false} pinned={false} revealed={revealed()}
      actions={[
        { id: 'read', label: 'sessions.sidebar.session.swipe.markUnread', icon: 'mail' },
        { id: 'settle', label: 'sessions.sidebar.bulkActions.archive', icon: 'inbox-archive', destructive: true, fullSwipe: true },
      ]} onReveal={value => revealed.set(value)} onSelect={() => {}} onMenu={() => {}} onAction={() => {}} />
  </View>;
});
`);
    const steps = [
      'await app.drag("id:projects-task-color", {x:-92,y:0});',
      'await app.waitFor("id:projects-task-read-color"); await app.waitFor("id:projects-task-settle-color");',
      'const bg = id => app.viewStyle("id:" + id)?.backgroundColor;',
      'expect(bg("projects-task-read-color")).toBe(bg("surface-muted-reference"));',
      'expect(bg("projects-task-settle-color")).not.toBe(bg("status-error-reference"));',
      'expect(bg("projects-task-settle-color")).toMatch(/#e3121e|oklch\\(0.58 0.23 27\\)/i);',
    ].join('\n');
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry], { cwd: fixture.directory, input: steps, encoding: 'utf8', timeout: 45000 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}, 60000);

test('swiped-open task card stays open across Each list refreshes and action rail updates, and closes when deactivated', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  withProjectsNativeFixture(directory, 'home', fixture => {
    writeFileSync(path.join(fixture.directory, fixture.entry), `
import { computed, mount, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { ProjectsTaskCard, type TaskRailAction } from ${JSON.stringify(path.join(directory, 'projects-task-card'))};
mount(() => {
  const revealed = signal<string | null>(null);
  const current = signal(true);
  const tick = signal(0);
  const withSettle = signal(false);
  const items = computed(() => {
    const rev = tick();
    return [{ key: 'task-1', id: 'task-1', archived: false, title: 'Task rev ' + rev }];
  });
  return <View class="flex-1 bg-background">
    <Button testID="refresh-list" onPress={() => tick.set(tick() + 1)}><Text>Refresh</Text></Button>
    <Button testID="add-settle" onPress={() => withSettle.set(true)}><Text>Add settle</Text></Button>
    <Button testID="deactivate" onPress={() => current.set(false)}><Text>Deactivate</Text></Button>
    <Each of={items()} key={i => i.key}>{item => {
      const actions = computed<TaskRailAction[]>(() => [
        { id: 'read', label: 'sessions.sidebar.session.swipe.markUnread', icon: 'mail' },
        { id: 'pin', label: 'sessions.sidebar.session.menu.pin', icon: 'pushpin' },
        ...(withSettle() ? [{ id: 'settle' as const, label: 'sessions.sidebar.bulkActions.archive' as const, icon: 'inbox-archive' as const, destructive: true, fullSwipe: true }] : []),
      ]);
      return <ProjectsTaskCard id={item().id} identity={'active:' + item().key + ':' + item().archived} title={item().title} activity="" indicator="idle" current={current()} unread={false} pinned={false} revealed={revealed()}
        actions={actions()} onReveal={value => revealed.set(value)} onSelect={() => {}} onMenu={() => {}} onAction={() => {}} />;
    }}</Each>
  </View>;
});
`);
    const steps = [
      'await app.drag("id:projects-task-task-1", {x:-96,y:0});',
      'await app.waitFor("id:projects-task-read-task-1");',
      'await app.waitFor("id:projects-task-pin-task-1");',
      // Re-emitting a fresh item object in <Each> with the same identity must not snap the open card back.
      'await app.press("id:refresh-list");',
      'await app.waitFor("text:Task rev 1");',
      'expect(app.shows("id:projects-task-read-task-1")).toBe(true);',
      'expect(app.shows("id:projects-task-pin-task-1")).toBe(true);',
      // Adding the settle action while open keeps the rail revealed and exposes the new action.
      'await app.press("id:add-settle");',
      'await app.waitFor("id:projects-task-settle-task-1");',
      'expect(app.shows("id:projects-task-read-task-1")).toBe(true);',
      // Losing page authority still closes the revealed rail.
      'await app.press("id:deactivate");',
      'await app.waitFor("id:projects-task-read-task-1", { state: "gone" });',
    ].join('\n');
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry], { cwd: fixture.directory, input: steps, encoding: 'utf8', timeout: 45000 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}, 60000);
