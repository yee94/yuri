import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { expect, test } from 'vitest';
import { withProjectsNativeFixture } from './tests/projects-native-runner.js';
import { readFileSync, writeFileSync } from 'node:fs';

function runHomePopoverFixture(steps: string[], platform: 'web' | 'ios' | 'android' = 'web') {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  withProjectsNativeFixture(directory, 'home', (fixture: { directory: string; entry: string; host: string }) => {
    const testEntry = 'home-popover.test.tsx';
    writeFileSync(path.join(fixture.directory, testEntry), [
      'import { expect, open, test } from "nsh/test";',
      `test("Projects Home on ${platform}", async () => {`,
      `const app = await open(${JSON.stringify(fixture.entry)}, { platform: ${JSON.stringify(platform)} });`,
      'try {', ...steps, '} finally { app.dispose(); }', '});',
    ].join('\n'));
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', testEntry, '--web-host', fixture.host], { cwd: fixture.directory, encoding: 'utf8', timeout: 45000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}

// Mount frames come from the real NSH layout engine; headless has no UIKit drawing.
test.each([50, 100, 105, 200])('Projects native layout preserves symmetric insets and rotation at %i%% density', padding => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  for (const [width, height, left, right] of [[402, 874, 0, 0], [874, 402, 47, 21], [1024, 1366, 0, 0]]) {
    withProjectsNativeFixture(root, 'home', (fixture: { directory: string; entry: string; host: string }) => {
      const source = readFileSync(path.join(root, 'projects-native.fixture.tsx'), 'utf8')
        .replace(/from '(\.\/[^']+)'/g, (_, specifier: string) => `from ${JSON.stringify(path.resolve(root, specifier))}`)
        .replace('mount(ProjectsFixture);', `
const ready = signal(false);
void appearanceFromSettings({ padding: ${padding} }, async () => ({ themes: [] })).then(value => {
  nativeAppearance.current.set({ ...value, uiFontFamily: 'system-ui', monoFontFamily: 'monospace', assistantFontFamilies: { light: 'system-ui', dark: 'system-ui' }, unsupportedFonts: [] }); ready.set(true);
});
mount(() => <View class="flex-1" style={{ paddingLeft: ${left}, paddingRight: ${right} }}><If when={ready()}><ProjectsFixture /></If></View>);`);
      writeFileSync(path.join(fixture.directory, fixture.entry), `import { nativeAppearance } from ${JSON.stringify(path.join(root, 'appearance'))};\nimport { appearanceFromSettings } from ${JSON.stringify(path.join(root, 'appearance-core'))};\n${source}`);
      const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', fixture.host, '--trace'], { cwd: fixture.directory, encoding: 'utf8', timeout: 45000, input: `await app.waitFor("id:projects-menu-p"); await app.setViewport(${width}, ${height});` });
      expect(result.error, result.stdout + result.stderr).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const frames = new Map<number, { x: number; width: number }>(), parents = new Map<number, number>(), ids = new Map<string, number>();
      for (const line of (result.stdout + result.stderr).split('\n')) {
        const insert = /Insert \{ parent: (\d+), child: (\d+)/.exec(line);
        if (insert) parents.set(Number(insert[2]), Number(insert[1]));
        const identity = /ViewProps \{ id: (\d+),.*test_id: Some\("([^"]+)"\)/.exec(line);
        if (identity) ids.set(identity[2], Number(identity[1]));
        const frame = /Frame \{ id: (\d+), x: (-?[\d.]+), y: -?[\d.]+, w: ([\d.]+)/.exec(line);
        if (frame) frames.set(Number(frame[1]), { x: Number(frame[2]), width: Number(frame[3]) });
      }
      const bounds = (key: string) => {
        let id = ids.get(key)!; expect(id, key).toBeDefined();
        const frame = frames.get(id)!; expect(frame, key).toBeDefined();
        let x = 0; const seen = new Set<number>();
        while (!seen.has(id)) { seen.add(id); x += frames.get(id)?.x ?? 0; const parent = parents.get(id); if (parent === undefined) break; id = parent; }
        return { x, width: frame.width };
      };
      const card = bounds('projects-card-p'), scroll = bounds('projects-home-scroll'), add = bounds('projects-open-menu');
      const shell = Math.min(452, width - left - right), inset = left + (width - left - right - shell) / 2 + 18;
      expect(scroll.width).toBe(width - left - right);
      expect(card.x).toBeCloseTo(inset, 1);
      expect(card.width).toBeCloseTo(shell - 36, 1);
      expect(add.x + add.width).toBeCloseTo(width - right - 22, 0);
      const menu = bounds('projects-menu-p'), toggle = bounds('projects-toggle-p');
      expect(menu.x + menu.width).toBeCloseTo(card.x + card.width - 4 * Math.sqrt(padding / 100), 0);
      expect(toggle.x).toBeCloseTo(card.x, 1);
      expect(toggle.x + toggle.width).toBeCloseTo(menu.x, 1);
    });
  }
}, 180000);

test('projects render through the native engine and open a real session target', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const script = [
    'await app.waitFor("text:Native projects fixture");',
    'await app.waitFor("text:Native projects conversation");',
    'expect(app.shows("id:project-worktree-/linked/first")).toBe(false);',
    'await app.press("id:projects-more-/repo");',
    'await app.waitFor("id:project-session-linked-session");',
    'expect(app.texts()).toContain("native-first-branch · first");',
    'expect(app.texts().join("\\n")).not.toMatch(/Invalid active snapshot|Unexpected projects request/);',
    'await app.press("id:project-session-linked-session");',
    'expect(app.texts()).toContain("/linked/first");',
    'const before = app.texts().filter(text => text === "Native projects conversation").length;',
    'await app.press("id:project-session-projects_session >> nth=0");',
    'expect(app.texts().filter(text => text === "Native projects conversation").length).toBeGreaterThan(before);',
  ].join('\n');
  withProjectsNativeFixture(directory, 'home', (fixture: { directory: string; entry: string; host: string }) => {
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', fixture.host], { cwd: fixture.directory, input: script, encoding: 'utf8', timeout: 45000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}, 60000);

test('project artwork survives session return and shares the versioned cache with task cards', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  withProjectsNativeFixture(root, 'home', (fixture: { directory: string; entry: string; host: string }) => {
    const source = readFileSync(path.join(root, 'projects-native.fixture.tsx'), 'utf8')
      .replace(/from '(\.\/[^']+)'/g, (_, specifier: string) => `from ${JSON.stringify(path.resolve(root, specifier))}`)
      .replace('import { sessionsFrom }', 'import { projectsFrom, sessionsFrom }')
      .replace("const admission = projectsFixtureAdmission(() => app.projects.set([{ id: 'p', name: 'Native projects fixture', path: '/repo' }]));", `
  const projectIcon = (updatedAt: number, source: 'auto' | 'custom') => app.projects.set(projectsFrom({ projects: [
    { id: 'p', label: 'Native projects fixture', path: '/repo', iconImage: { updatedAt, source, mime: 'image/svg+xml' } },
  ] }));
  const admission = projectsFixtureAdmission(() => projectIcon(10, 'auto'));`)
      .replace('const settleAudit = signal', 'const covered = signal(false);\n  const settleAudit = signal')
      .replace('<ProjectsHome active={visible()} onOpenChat={target => { opened.set(target.title); targetDirectory.set(target.directory); }}',
        '<ProjectsHome active={visible() && !covered()} onOpenChat={target => { opened.set(target.title); targetDirectory.set(target.directory); covered.set(true); }}')
      .replace('<Text>{audit()}</Text>', `<Text>{audit()}</Text>
        <If when={covered()}><Button testID="fixture-return-to-projects" onPress={() => { void captureHostRequest()('/fixture/projects-refresh-on-return').then(() => covered.set(false)); }}><Text>Back to projects</Text></Button></If>
        <Button testID="fixture-release-return-refresh" onPress={() => { void captureHostRequest()('/fixture/projects-release-return-refresh'); }}><Text>Release background refresh</Text></Button>
        <Button testID="fixture-icon-reads" onPress={() => { void captureHostRequest()('/fixture/project-icon-reads').then(value => audit.set(String(value))); }}><Text>Audit icons</Text></Button>
        <Button testID="fixture-icon-change" onPress={() => projectIcon(11, 'custom')}><Text>Change icon</Text></Button>
        <Button testID="fixture-icon-invalid" onPress={() => projectIcon(12, 'custom')}><Text>Invalid icon</Text></Button>`);
    writeFileSync(path.join(fixture.directory, fixture.entry), source);
    const script = [
      'await app.waitFor("id:projects-card-p");',
      'await app.waitFor("id:native-project-image");',
      'await app.press("id:project-session-projects_session >> nth=0");',
      'await app.waitFor("id:fixture-return-to-projects");',
      'expect(app.shows("id:native-project-image")).toBe(true);',
      'await app.press("id:fixture-return-to-projects");',
      'await app.waitFor("id:fixture-return-to-projects", {state:"gone"});',
      'expect(app.shows("id:native-project-image")).toBe(true);',
      'expect(app.shows("text:Extra fixture row 0")).toBe(true);',
      'expect(app.shows("text:Conversation refreshed in background")).toBe(false);',
      'await app.press("id:fixture-release-return-refresh");',
      'await app.waitFor("text:Conversation refreshed in background");',
      'expect(app.shows("id:native-project-image")).toBe(true);',
      'await app.press("id:projects-home-view"); await app.press("id:projects-option-tasks");',
      'await app.waitFor("id:projects-task-projects_session");',
      'await app.waitFor("id:native-project-image >> nth=1");',
      'await app.press("id:fixture-icon-reads"); await app.waitFor("text:icon reads:1");',
      'await app.press("id:fixture-icon-change");',
      'await app.waitFor("id:native-project-image >> nth=1");',
      'await app.press("id:fixture-icon-reads"); await app.waitFor("text:icon reads:2");',
      'await app.failImages("data:image/png;*");',
      'await app.waitFor("id:native-project-image", {state:"gone"});',
      'await app.press("id:fixture-icon-invalid");',
      'await app.press("id:fixture-icon-reads"); await app.waitFor("text:icon reads:3");',
      'expect(app.shows("id:native-project-image")).toBe(false);',
    ].join('\n');
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', fixture.host, '--trace'], { cwd: fixture.directory, input: script, encoding: 'utf8', timeout: 45000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, (result.stdout + result.stderr).slice(-5000)).toBe(0);
    expect((result.stdout + result.stderr).includes('test_id: Some("outer-header-loading")')).toBe(false);
  });
}, 60000);

test('project artwork stays mounted on return and starts visible on a warm remount', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  withProjectsNativeFixture(root, 'home', (fixture: { directory: string; entry: string; host: string }) => {
    writeFileSync(path.join(fixture.directory, fixture.entry), `
      import { mount, signal, Text, View } from 'nsh';
      import { Button, createNavStack, NavPage, NavStack } from 'nsh/base';
      import { ProjectsHome } from ${JSON.stringify(path.join(root, 'projects'))};
      import { app, captureHostRequest } from ${JSON.stringify(path.join(root, 'state'))};
      import { projectsFixtureAdmission } from ${JSON.stringify(path.join(root, 'tests/projects-fixture-admission'))};
      const publishProject = () => app.projects.set([{ id: 'p', name: 'Native projects fixture', path: '/repo', iconImage: { updatedAt: 10 } }]);
      function Fixture() {
        const admission = projectsFixtureAdmission(publishProject);
        const nav = createNavStack<'home' | 'session'>(['home']);
        const revision = signal(0), audit = signal('');
        return <If when={admission.ready()}><NavStack state={nav}>{route => route === 'home'
          ? <NavPage title="Projects"><View class="flex-1 flex-col"><Each of={[revision()]} key={value => value}>{() =>
              <ProjectsHome active={nav.routes().length === 1} onOpenChat={() => nav.push('session')}
                onOpenProject={() => {}} onOpenFiles={() => {}} onOpenChanges={() => {}} onAddProject={() => {}} onEditProject={() => {}} />}
              </Each>
              <Button testID="fixture-remount" onPress={() => revision.set(revision() + 1)}><Text>Remount Projects</Text></Button>
              <Button testID="fixture-icon-reads" onPress={() => { void captureHostRequest()('/fixture/project-icon-reads').then(value => audit.set(String(value))); }}><Text>Read audit</Text></Button>
              <Text>{audit()}</Text></View></NavPage>
          : <NavPage title="Session"><Button testID="fixture-refresh-project" onPress={publishProject}><Text>Refresh project</Text></Button>
              <Button testID="fixture-back" onPress={() => nav.pop()}><Text>Back</Text></Button></NavPage>
        }</NavStack></If>;
      }
      mount(Fixture);
    `);
    const script = [
      'await app.waitFor("id:native-project-image");',
      'await app.press("id:project-session-projects_session >> nth=0");',
      'await app.press("id:fixture-refresh-project");',
      'await app.press("id:fixture-back");',
      'await app.waitFor("id:native-project-image");',
      'await app.press("id:fixture-remount");',
      'await app.waitFor("id:native-project-image");',
      'await app.press("id:fixture-icon-reads");',
      'await app.waitFor("text:icon reads:1");',
    ].join('\n');
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', fixture.host, '--trace'], { cwd: fixture.directory, input: script, encoding: 'utf8', timeout: 45000 });
    const trace = result.stdout + result.stderr;
    expect(result.error, trace.slice(-5000)).toBeUndefined();
    expect(result.status, trace.slice(-5000)).toBe(0);
    const [beforeRemount, afterRemount] = trace.split('── press(id:fixture-remount)');
    const imageIDs = (segment: string) => [...new Set([...segment.matchAll(/ViewProps \{ id: (\d+),.*test_id: Some\("native-project-image"\)/g)].map(match => match[1]))];
    expect(imageIDs(beforeRemount!)).toHaveLength(1);
    const mounted = imageIDs(afterRemount!);
    expect(mounted).toHaveLength(1);
    expect(mounted).not.toEqual(imageIDs(beforeRemount!));
    const firstOpacity = new RegExp(`ViewStyle \\{ id: ${mounted[0]},.*opacity: ([\\d.]+)`).exec(afterRemount!)?.[1];
    expect(Number(firstOpacity ?? 1)).toBe(1);
  });
}, 60000);

test('production Projects retains expanded paging through collapse/remount and hidden tabs', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  withProjectsNativeFixture(directory, 'home', (fixture: { directory: string; entry: string; host: string }) => {
    const script = [
      'await app.waitFor("id:projects-more-/repo");',
      'expect(app.shows("id:project-session-fixture_extra_3")).toBe(false);',
      'await app.press("id:projects-more-/repo");',
      'await app.waitFor("id:project-session-fixture_extra_3");',
      'await app.press("id:projects-toggle-p");',
      'await app.waitFor("id:project-session-fixture_extra_3", { state: "gone" });',
      'await app.press("id:fixture-projects-tab"); await app.press("id:fixture-projects-tab");',
      'expect(app.shows("id:project-session-fixture_extra_3")).toBe(false);',
      'await app.press("id:projects-toggle-p");',
      'await app.waitFor("id:project-session-fixture_extra_3");',
      'await app.press("id:projects-fewer-/repo");',
      'await app.waitFor("id:project-session-fixture_extra_3", { state: "gone" });',
      'expect(app.shows("id:projects-more-/repo")).toBe(true);',
      'expect(app.shows("id:project-worktree-/linked/first")).toBe(false);',
      'await app.press("id:fixture-projects-audit"); await app.waitFor("text:directory reads:1");',
      'await app.press("id:projects-more-/repo");',
      'await app.waitFor("id:project-session-linked-session");',
      'await app.press("id:fixture-projects-audit"); await app.waitFor("text:directory reads:1");',
      'await app.press("id:projects-more-/repo");',
      'await app.press("id:fixture-projects-audit"); await app.waitFor("text:directory reads:2");',
    ].join('\n');
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', fixture.host], { cwd: fixture.directory, input: script, encoding: 'utf8', timeout: 45000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}, 60000);

test('Home switches to Tasks, filters live unread, and retries the same archived cursor without losing adopted rows', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const script = [
    'await app.waitFor("id:project-session-projects_session >> nth=0");',
    'await app.press("id:projects-toggle-p");',
    'expect(app.accessibility("id:projects-home-view")).toMatchObject({role:"button", name:"Switch view", expanded:false});',
    'await app.press("id:projects-home-view");',
    'await app.waitFor("id:projects-option-projects");',
    'expect(app.accessibility("id:projects-home-view")?.expanded).toBe(true);',
    'expect(app.accessibility("id:projects-option-projects")).toMatchObject({role:"menuitem", selected:true});',
    'expect(app.shows("id:projects-action-options")).toBe(false);',
    'await app.keyboard.press("escape");',
    'await app.waitFor("id:projects-option-tasks", {state:"gone"});',
    'expect(app.accessibility("id:projects-home-view")?.expanded).toBe(false);',
    'await app.press("id:projects-home-view");',
    'await app.press("id:projects-option-tasks");',
    'await app.waitFor("id:projects-task-projects_session");',
    'await app.waitFor("text:main");',
    'expect(app.shows("id:projects-task-fixture_extra_3")).toBe(false);',
    'await app.press("id:projects-task-filter-unread");',
    'await app.waitFor("id:projects-task-projects_session", {state:"gone"});',
    'await app.waitFor("id:projects-task-filtered-empty-artwork");',
    'await app.waitFor("text:No matching tasks");',
    'expect(app.shows("id:projects-task-new-session")).toBe(false);',
    'await app.press("id:fixture-tasks-complete");',
    'await app.waitFor("id:projects-task-projects_session");',
    'expect(app.shows("id:projects-task-filtered-empty-artwork")).toBe(false);',
    'await app.press("id:projects-task-projects_session");',
    'await app.waitFor("id:projects-task-projects_session", {state:"gone"});',
    'await app.press("id:projects-task-filter-archived");',
    'await app.waitFor("id:projects-task-archived-head");',
    'await app.waitFor("id:projects-task-fixture_extra_3");',
    'await app.waitFor("id:projects-task-archive-retry");',
    'expect(app.shows("id:projects-task-archived-head")).toBe(true);',
    'await app.press("id:projects-task-archive-retry");',
    'await app.waitFor("id:projects-task-archived-tail");',
    'await app.press("id:projects-task-archived-tail");',
    'expect(app.texts().slice(-2)).toEqual(["Archived tail", "/repo/first"]);',
    'await app.press("id:projects-home-view");',
    'await app.press("id:projects-option-projects");',
    'await app.waitFor("id:projects-card-p");',
    'expect(app.shows("id:project-session-fixture_extra_1")).toBe(false);',
  ].join('\n');
  withProjectsNativeFixture(directory, 'home', (fixture: { directory: string; entry: string; host: string }) => {
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', fixture.host], { cwd: fixture.directory, input: script, encoding: 'utf8', timeout: 45000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}, 60000);

test('Home instance picker dispatches only an explicit available saved connection', () => {
  runHomePopoverFixture([
    'await app.waitFor("id:projects-open-menu");',
    'await app.press("id:projects-open-menu");',
    'await app.waitFor("id:projects-option-remote");',
    'expect(app.shows("id:projects-option-remote-projects")).toBe(false);',
    'expect(app.accessibility("id:projects-open-menu")?.expanded).toBe(true);',
    'expect(app.enabled("id:projects-option-fixture")).toBe(false);',
    'expect(app.enabled("id:projects-option-unavailable")).toBe(false);',
    'expect(app.shows("text:Selected instance: remote")).toBe(false);',
    'await app.press("id:projects-option-remote");',
    'await app.waitFor("text:Selected instance: remote");',
    'await app.waitFor("id:projects-option-remote", {state:"gone"});',
  ]);
}, 60000);

test('Tasks display the Host execution time on first open', () => {
  runHomePopoverFixture([
    'await app.waitFor("id:projects-indicator-projects_session-running >> nth=0");',
    'await app.press("id:projects-home-view"); await app.press("id:projects-option-tasks");',
    'await app.waitFor("id:projects-task-projects_session");',
    'expect(app.texts()).toContain("Running 7m");',
  ]);
}, 60000);

test('Tasks retain downloaded artwork and running times through app suspension until the Host confirms completion', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  withProjectsNativeFixture(root, 'home', (fixture: { directory: string; entry: string; host: string }) => {
    writeFileSync(path.join(fixture.directory, fixture.entry), `
      import { mount, signal, Text, View } from 'nsh';
      import { Button } from 'nsh/base';
      import { ProjectsHome } from ${JSON.stringify(path.join(root, 'projects'))};
      import { app, captureHostOperation, captureHostRequest, observeRuntime, refresh, runtimeLifecycle } from ${JSON.stringify(path.join(root, 'state'))};
      import { language } from ${JSON.stringify(path.join(root, 'i18n'))};
      language.set('en');
      mount(() => {
        runtimeLifecycle(); observeRuntime(() => {});
        const paused = signal(false), audit = signal('');
        return <View class="flex-1 flex-col">
          <Button testID="fixture-pause-refresh" disabled={!captureHostOperation().current()} onPress={async () => {
            const request = captureHostRequest();
            await request('/fixture/projects-task-start-without-index');
            await request('/fixture/projects-hold-active-refresh');
            await refresh(); paused.set(true);
          }}><Text>{paused() ? 'Refresh paused' : 'Pause refresh'}</Text></Button>
          <Button testID="fixture-confirm-completion" disabled={!captureHostOperation().current()} onPress={async () => {
            const request = captureHostRequest();
            await request('/fixture/projects-finish-while-suspended');
            audit.set(String(await request('/fixture/project-icon-reads')));
          }}><Text>Confirm completion</Text></Button>
          <Text>{audit()}</Text>
          <If when={!!app.connection()}><ProjectsHome active onOpenChat={() => {}} onOpenProject={() => {}}
            onOpenFiles={() => {}} onOpenChanges={() => {}} onAddProject={() => {}} onEditProject={() => {}} /></If>
        </View>;
      });
    `);
    const input = [
      'await app.waitFor("id:projects-indicator-projects_session-running >> nth=0");',
      'await app.press("id:fixture-pause-refresh"); await app.waitFor("text:Refresh paused");',
      'await app.press("id:projects-home-view"); await app.press("id:projects-option-tasks");',
      'await app.waitFor("text:Running 7m"); await app.waitFor("text:Running 5m");',
      'await app.waitFor("id:native-project-image >> nth=1");',
      'const retained = () => [app.shows("id:native-project-image >> nth=1"), app.shows("text:Running 7m"), app.shows("text:Running 5m")];',
      'await app.setLifecycle("background"); expect(retained()).toEqual([true, true, true]);',
      'await app.setLifecycle("active"); expect(retained()).toEqual([true, true, true]);',
      'await app.press("id:fixture-confirm-completion"); await app.waitFor("text:icon reads:1");',
      'await app.waitFor("text:Running 7m", {state:"gone"}); await app.waitFor("text:Running 5m", {state:"gone"});',
      'expect(app.shows("id:native-project-image >> nth=1")).toBe(true);',
    ].join('\n');
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', fixture.host], { cwd: fixture.directory, input, encoding: 'utf8', timeout: 20000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}, 30000);

test('a running task retains its status when covered and updates the same text on a timer', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  withProjectsNativeFixture(root, 'home', (fixture: { directory: string; entry: string }) => {
    writeFileSync(path.join(fixture.directory, fixture.entry), `
      import { mount, signal, Text, View } from 'nsh';
      import { Button } from 'nsh/base';
      import { ProjectsTaskCard } from ${JSON.stringify(path.join(root, 'projects-task-card'))};
      import { language } from ${JSON.stringify(path.join(root, 'i18n'))};
      language.set('en');
      mount(() => {
        const current = signal(true), startedAt = signal(Date.now() - 120_000);
        return <View>
          <ProjectsTaskCard id="task" identity="task" title="Fixture task" activity="Yesterday" startedAt={startedAt()}
            indicator="running" unread={false} pinned={false} current={current()} revealed={null} actions={[]}
            onReveal={() => {}} onSelect={() => current.set(false)} onMenu={() => {}} onAction={() => {}} />
          <Button testID="fixture-resume" onPress={() => current.set(true)}><Text>Resume</Text></Button>
          <Button testID="fixture-correct-start" onPress={() => startedAt.set(Date.now() - 58_000)}><Text>Correct start</Text></Button>
        </View>;
      });
    `);
    const input = [
      'await app.waitFor("text:Running 2m");',
      'await app.press("id:projects-task-task");',
      'expect(app.enabled("id:projects-task-task")).toBe(false);',
      'expect(app.texts()).toContain("Running 2m");',
      'await app.press("id:fixture-resume");',
      'await app.press("id:fixture-correct-start");',
      'await app.waitFor("text:Running 1m");',
    ].join('\n');
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--trace'], { cwd: fixture.directory, input, encoding: 'utf8', timeout: 20000 });
    const trace = result.stdout + result.stderr;
    expect(result.error, trace.slice(-5000)).toBeUndefined();
    expect(result.status, trace.slice(-5000)).toBe(0);
    const labelIDs = [...trace.matchAll(/Text \{ id: (\d+),.*Running (?:2m|1m)/g)].map(match => match[1]);
    expect(labelIDs.length).toBeGreaterThanOrEqual(2);
    expect(new Set(labelIDs).size).toBe(1);
  });
}, 30000);

test('Projects replace the fallback running indicator with unread on product-stream completion', () => {
  runHomePopoverFixture([
    'await app.waitFor("id:projects-indicator-projects_session-running >> nth=0");',
    'await app.press("id:fixture-tasks-complete-product");',
    'await app.waitFor("id:projects-indicator-projects_session-completed-unread >> nth=0");',
    'expect(app.shows("id:projects-indicator-projects_session-running >> nth=0")).toBe(false);',
    'await app.press("id:projects-home-view"); await app.press("id:projects-option-tasks");',
    'await app.press("id:projects-task-filter-unread");',
    'await app.waitFor("id:projects-task-projects_session");',
    'expect(app.texts().some(text => /^Running /.test(text))).toBe(false);',
  ]);
}, 60000);

test('Tasks show elapsed time even when the index has no busy status', () => {
  runHomePopoverFixture([
    'await app.waitFor("id:projects-indicator-projects_session-running >> nth=0");',
    'await app.press("id:fixture-enable-work-lifecycle");',
    'await app.press("id:fixture-tasks-start-without-index");',
    'await app.press("id:projects-home-view"); await app.press("id:projects-option-tasks");',
    'await app.waitFor("text:Running 5m");',
    'expect(app.texts().some(text => /^Running ≥\\d+s$/.test(text))).toBe(true);',
  ]);
}, 60000);

test.each(['ios', 'android'] as const)('Projects Home shows unread beside the pin until the pinned session is opened on %s', platform => {
  runHomePopoverFixture([
    'await app.waitFor("id:projects-indicator-projects_session-running >> nth=0");',
    'expect(app.shows("id:projects-pinned-card")).toBe(false);',
    'await app.press("id:project-session-menu-projects_session >> nth=0");',
    'await app.press("id:projects-session-option-pin");',
    'await app.waitFor("id:projects-pinned-card");',
    'expect(app.shows("text:Pinned")).toBe(true);',
    'expect(app.shows("id:project-session-touch-__pinned__-projects_session")).toBe(true);',
    'const dot = "id:projects-unread-dot-projects_session >> nth=0";',
    'const project = "id:projects-pinned-session-project-projects_session";',
    'expect(app.shows(dot)).toBe(false);',
    'await app.press("id:fixture-tasks-complete-product");',
    'await app.waitFor(dot);',
    'const labelX = app.layout(project).x;',
    'expect(app.layout(dot).x + app.layout(dot).width).toBeLessThan(labelX);',
    'await app.press("id:project-session-projects_session >> nth=0");',
    'await app.waitFor(dot, {state:"gone"});',
    'expect(app.layout(project).x).toBe(labelX);',
    'await app.press("id:project-session-menu-projects_session >> nth=0");',
    'await app.press("id:projects-session-option-pin");',
    'await app.waitFor("id:projects-pinned-card", {state:"gone"});',
    'expect(app.shows("id:projects-indicator-projects_session-idle >> nth=0")).toBe(true);',
  ], platform);
}, 60000);

test('Projects archive Undo floats above the list and restores the session or opens archived sessions', () => {
  runHomePopoverFixture([
    'const row = "id:project-session-fixture_extra_1";',
    'const toast = "id:projects-archive-toast";',
    'const undo = toast + "-undo";',
    'async function archive() {',
    '  await app.press("id:project-session-menu-fixture_extra_1");',
    '  await app.press("id:projects-session-option-archive");',
    '  await app.waitFor(undo);',
    '  await app.waitFor(row, {state:"gone"});',
    '}',
    'await app.waitFor(row);',
    'const beforeY = app.layout("id:projects-card-p").y;',
    'await archive();',
    'expect(app.layout("id:projects-card-p").y).toBe(beforeY);',
    'await app.press(undo);',
    'await app.waitFor(row);',
    'await app.waitFor(toast, {state:"gone"});',
    'await archive();',
    'await app.press(toast + "-secondary");',
    'await app.waitFor("text:Archived sessions opened");',
    'await app.waitFor(toast, {state:"gone"});',
    'expect(app.shows(row)).toBe(false);',
  ]);
}, 60000);

test('only a truly archived card restores; retry reads back without replaying PUT and preserves Search and page failure', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const script = [
    'await app.waitFor("id:projects-home-view");',
    'await app.press("id:projects-home-view"); await app.press("id:projects-option-tasks");',
    'await app.waitFor("id:projects-task-projects_session");',
    'expect(app.shows("id:projects-task-restore-projects_session")).toBe(false);',
    'await app.press("id:projects-task-filter-archived");',
    'await app.waitFor("id:projects-task-menu-archived-head");',
    'await app.waitFor("id:projects-task-fixture_extra_3");',
    'expect(app.shows("id:projects-task-restore-fixture_extra_3")).toBe(false);',
    'await app.waitFor("id:projects-task-archive-retry");',
    'await app.press("id:projects-task-menu-archived-head"); await app.press("id:projects-task-option-restore");',
    'await app.press("id:fixture-projects-audit"); await app.waitFor("text:Restore PUT 1, verify GET 1, archive head GET 1");',
    'await app.press("id:projects-open-search"); await app.waitFor("id:projects-search");',
    'await app.type("id:projects-search", "restore fixture"); await app.waitFor("text:Restore fixture search result");',
    'await app.press("id:projects-search-close");',
    'await app.waitFor("id:projects-task-menu-archived-head");',
    'await app.press("id:projects-task-filter-active"); await app.press("id:projects-task-filter-archived");',
    'await app.press("id:projects-task-menu-fixture_extra_3");',
    'expect(app.shows("id:projects-task-option-restore")).toBe(false);',
    'await app.press("id:projects-task-options-close");',
    'await app.press("id:projects-task-menu-archived-head"); await app.press("id:projects-task-option-restore");',
    'await app.waitFor("id:projects-task-archived-head", {state:"gone"});',
    'await app.waitFor("id:projects-task-archive-retry"); await app.press("id:projects-task-archive-retry");',
    'await app.waitFor("id:projects-task-archived-tail");',
    'await app.press("id:fixture-projects-audit"); await app.waitFor("text:Restore PUT 1, verify GET 2, archive head GET 1");',
  ].join('\n');
  withProjectsNativeFixture(directory, 'home', (fixture: { directory: string; entry: string; host: string }) => {
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', fixture.host], { cwd: fixture.directory, input: script, encoding: 'utf8', timeout: 45000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}, 60000);

test('active task list expands another page when scrolled to the bottom', () => {
  runHomePopoverFixture([
    'await app.waitFor("id:projects-home-view");',
    'await app.press("id:projects-home-view"); await app.press("id:projects-option-tasks");',
    'await app.press("id:fixture-tasks-enable-paging");',
    'await app.waitFor("id:projects-task-page_extra_0");',
    'expect(app.layout("id:projects-task-page_extra_34")).toBe(null);',
    'await app.scroll("id:projects-home-scroll", 5000);',
    'await app.waitFor("id:projects-task-page_extra_34");',
    'expect(app.layout("id:projects-task-more")).toBe(null);',
  ]);
}, 60000);

test('task settlement works without a capability flag, keeps the card on failure, reconciles writes and restores with DELETE', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const script = [
    'await app.waitFor("id:projects-home-view");',
    'await app.press("id:projects-home-view"); await app.press("id:projects-option-tasks");',
    'await app.waitFor("id:projects-task-fixture_extra_1");',
    'await app.press("id:projects-task-menu-projects_session");',
    'expect(app.shows("id:projects-task-option-settle")).toBe(false);',
    'await app.press("id:projects-task-options-close");',
    'await app.drag("id:projects-task-projects_session", {x:-96,y:0});',
    'await app.waitFor("id:projects-task-pin-projects_session");',
    'expect(app.shows("id:projects-task-settle-projects_session")).toBe(false);',
    'await app.drag("id:projects-task-fixture_extra_1", {x:1,y:36});',
    'expect(app.shows("id:projects-task-settle-fixture_extra_1")).toBe(false);',
    'await app.drag("id:projects-task-fixture_extra_1", {x:-96,y:0});',
    'await app.waitFor("id:projects-task-settle-fixture_extra_1");',
    'expect(app.shows("id:projects-task-read-fixture_extra_1")).toBe(true);',
    'expect(app.shows("id:projects-task-pin-fixture_extra_1")).toBe(true);',
    'await app.press("id:projects-task-settle-fixture_extra_1");',
    'await app.press("id:fixture-projects-audit"); await app.waitFor("text:Settle POST 1, unsettle DELETE 0, archive PUT 0");',
    'expect(app.shows("id:projects-task-fixture_extra_1")).toBe(true);',
    'await app.press("id:projects-task-menu-fixture_extra_1"); await app.press("id:projects-task-option-settle");',
    'await app.press("id:fixture-projects-audit"); await app.waitFor("text:Settle POST 2, unsettle DELETE 0, archive PUT 0");',
    'expect(app.shows("id:projects-task-fixture_extra_1")).toBe(true);',
    'await app.press("id:projects-task-menu-fixture_extra_1"); await app.press("id:projects-task-option-settle");',
    'await app.waitFor("id:projects-task-fixture_extra_1", {state:"gone"});',
    'await app.press("id:projects-task-filter-archived");',
    'await app.waitFor("id:projects-task-fixture_extra_1");',
    'expect(app.shows("id:projects-task-restore-fixture_extra_1")).toBe(false);',
    'await app.drag("id:projects-task-fixture_extra_1", {x:-320,y:0});',
    'await app.waitFor("id:projects-task-fixture_extra_1", {state:"gone"});',
    'await app.press("id:projects-task-filter-active");',
    'await app.waitFor("id:projects-task-fixture_extra_1");',
    'await app.press("id:fixture-projects-audit"); await app.waitFor("text:Settle POST 2, unsettle DELETE 1, archive PUT 0");',
    'await app.drag("id:projects-task-fixture_extra_1", {x:-96,y:0});',
    'await app.dragAndHold("id:projects-task-settle-fixture_extra_1", {x:-165,y:0});',
    'expect(app.layout("id:projects-task-settle-fixture_extra_1").width).toBeGreaterThan(192);',
    'expect(app.shows("id:projects-task-fixture_extra_1")).toBe(true);',
    'await app.drop();',
    'await app.press("id:fixture-projects-audit"); await app.waitFor("text:Settle POST 3, unsettle DELETE 1, archive PUT 0");',
  ].join('\n');
  withProjectsNativeFixture(directory, 'home', (fixture: { directory: string; entry: string; host: string }) => {
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', fixture.host], { cwd: fixture.directory, input: script, encoding: 'utf8', timeout: 45000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}, 60000);

test.each(['ios', 'android'] as const)('task card long press drags to reorder instead of opening More on %s; menu button, swipe rail, and unread filter stay intact', os => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const steps = [
    'await app.waitFor("id:projects-home-view");',
    'await app.press("id:projects-home-view"); await app.press("id:projects-option-tasks");',
    'const row = "id:projects-task-fixture_extra_1", read = "id:projects-task-read-fixture_extra_1";',
    'await app.waitFor(row);',
    'const newer = "id:projects-task-fixture_extra_0"; await app.waitFor(newer);',
    'const followsNewer = () => app.layout(row).y > app.layout(newer).y;',
    'expect(followsNewer()).toBe(true);',
    // Stationary long press never opens the options sheet or the session.
    'await app.longPress(row);',
    'expect(app.shows("id:projects-task-option-toggleRead")).toBe(false);',
    'expect(app.dialogs()).toHaveLength(0);',
    // Hold + vertical drag lifts the drag overlay and reorders the task above its sibling.
    'const distance = app.layout(row).y - app.layout(newer).y;',
    'await app.dragAndHold(row, { x: 0, y: -distance }, { hold: 400 });',
    'await app.waitFor("id:projects-task-drag-overlay");',
    'await app.drop();',
    'await app.waitFor("id:projects-task-drag-overlay", { state: "gone" });',
    'await app.waitUntil(() => app.layout(row).y < app.layout(newer).y);',
    'expect(app.shows("id:projects-task-option-toggleRead")).toBe(false);',
    // Drag back down so subsequent order assertions preserve the original relative position.
    'await app.dragAndHold(row, { x: 0, y: distance }, { hold: 400 });',
    'await app.waitFor("id:projects-task-drag-overlay");',
    'await app.drop();',
    'await app.waitFor("id:projects-task-drag-overlay", { state: "gone" });',
    'await app.waitUntil(() => followsNewer());',
    // Swipe rail and explicit More button still open actions and share the unread filter.
    'await app.drag(row, {x:-90,y:0}); await app.waitFor(read);',
    'await app.drag(read, {x:80,y:0}); await app.waitFor(read, {state:"gone"});',
    'await app.drag(row, {x:-90,y:0}); await app.waitFor(read);',
    'await app.press(read);',
    'expect(followsNewer()).toBe(true);',
    'await app.press("id:projects-task-filter-unread"); await app.waitFor(row);',
    'await app.press("id:projects-task-menu-fixture_extra_1"); await app.press("id:projects-task-option-toggleRead");',
    'await app.waitFor(row, {state:"gone"});',
    'await app.press("id:projects-task-filter-active"); await app.waitFor(row);',
    'expect(followsNewer()).toBe(true);',
  ];
  withProjectsNativeFixture(directory, 'home', fixture => {
    const testEntry = `task-drag-${os}.test.tsx`;
    writeFileSync(path.join(fixture.directory, testEntry), [
      'import { expect, open, test } from "nsh/test";',
      `test("task card long press drags to reorder on ${os}", async () => {`,
      `const app = await open(${JSON.stringify(fixture.entry)}, { platform: ${JSON.stringify(os)} });`,
      'try {', ...steps, '} finally { app.dispose(); }', '});',
    ].join('\n'));
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', testEntry, '--web-host', fixture.host], { cwd: fixture.directory, encoding: 'utf8', timeout: 45000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}, 60000);

test.each([320, 402])('task cards use full-width flat rows with an inset filter at %ipt', width => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const steps = [
    `await app.setViewport(${width}, 874);`,
    'await app.waitFor("id:projects-home-view");',
    'await app.press("id:projects-home-view"); await app.press("id:projects-option-tasks");',
    'await app.waitFor("id:projects-task-menu-fixture_extra_1");',
  ].join('\n');
  withProjectsNativeFixture(directory, 'home', fixture => {
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', fixture.host, '--trace'], { cwd: fixture.directory, input: steps, encoding: 'utf8', timeout: 45000 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout.slice(-2000) + result.stderr.slice(-2000)).toBe(0);
    const ids = new Map<string, number>(), frames = new Map<number, { x: number; y: number; width: number; height: number }>();
    for (const line of (result.stdout + result.stderr).split('\n')) {
      const identity = /ViewProps \{ id: (\d+),.*test_id: Some\("([^"]+)"\)/.exec(line);
      if (identity) ids.set(identity[2]!, Number(identity[1]));
      const frame = /Frame \{ id: (\d+), x: (-?[\d.]+), y: (-?[\d.]+), w: ([\d.]+), h: ([\d.]+)/.exec(line);
      if (frame) frames.set(Number(frame[1]), { x: Number(frame[2]), y: Number(frame[3]), width: Number(frame[4]), height: Number(frame[5]) });
    }
    const get = (id: string) => frames.get(ids.get(id)!);
    expect(get('projects-task-filter-active')).toMatchObject({ height: 36 });
    expect(get('projects-task-filter-active')?.width).toBeCloseTo((width - 36) / 3, 0);
    expect(get('projects-task-row-fixture_extra_1')).toMatchObject({ width, height: 88 });
    expect(get('projects-task-menu-fixture_extra_1')).toMatchObject({ x: width - 36, y: 4, width: 36, height: 36 });
  });
}, 60000);

test.each([true, false])('task branches show no loading caption before the project read resolves (Git = %s)', isGit => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const steps = [
    'await app.waitFor("id:projects-home-view");',
    'await app.press("id:fixture-projects-audit"); await app.waitFor("text:task branch reads:0");',
    'await app.press("id:projects-home-view"); await app.press("id:projects-option-tasks");',
    'await app.waitFor("id:projects-task-branch-fixture_extra_1");',
    'expect(app.shows("id:projects-task-path-fixture_extra_1")).toBe(false);',
    'expect(app.texts()).not.toContain("Loading...");',
    'await app.press("id:fixture-projects-audit"); await app.waitFor("text:task branch reads:1");',
    'await app.press("id:projects-home-view"); await app.press("id:projects-option-projects");',
    'await app.press("id:projects-home-view"); await app.press("id:projects-option-tasks");',
    isGit
      ? 'await app.waitFor("text:task-root-branch"); expect(app.shows("id:projects-task-path-fixture_extra_1")).toBe(false);'
      : 'await app.waitFor("id:projects-task-path-fixture_extra_1"); expect(app.texts()).toContain("/repo"); expect(app.shows("id:projects-task-branch-fixture_extra_1")).toBe(false);',
    'expect(app.texts()).toContain("native-first-branch · first");',
    'await app.press("id:fixture-projects-audit"); await app.waitFor("text:task branch reads:2");',
  ].join('\n');
  withProjectsNativeFixture(directory, 'home', fixture => {
    const host = path.join(fixture.directory, 'task-branch-host.js'), source = path.join(fixture.directory, 'task-branch-host-entry.js');
    writeFileSync(source, `
import { createHost as base } from './host.js';
export function createHost(player) {
  const original = base(player);
  let reads = 0;
  return { call(name, input) {
    if (name === 'runtime.request' && input.path === '/fixture/projects-read-count') return { status: 200, body: 'task branch reads:' + reads };
    if (name === 'runtime.request' && input.path.startsWith('/api/git/status?') && input.path.endsWith('&mode=light')) {
      if (input.path !== '/api/git/status?directory=%2Frepo&mode=light') throw new Error('Unexpected task branch demand');
      if (++reads === 1) return { status: 503, body: {} };
      return { status: 200, body: ${JSON.stringify(isGit ? { current: 'task-root-branch' } : { isGitRepository: false, branch: null })} };
    }
    return original.call(name, input);
  } };
}`);
    const build = spawnSync('bun', ['build', source, '--target=browser', '--format=esm', '--outfile', host], { cwd: fixture.directory, encoding: 'utf8', timeout: 45000 });
    expect(build.status, build.stdout + build.stderr).toBe(0);
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', host], { cwd: fixture.directory, input: steps, encoding: 'utf8', timeout: 45000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}, 60000);

test('actual Home keeps the Projects surface mounted while retaining its explicit active fence', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(path.join(directory, 'application.tsx'), 'utf8');
  const tabs = source.slice(source.indexOf('function ConnectedHomeTabs'), source.indexOf('function Home()'));
  expect(tabs).toContain('const mounted = (tab: number) => shown(tab) || (visited() & (1 << tab)) !== 0;');
  expect(tabs).toContain('const active = (tab: number) => shown(tab) && nav.routes().length === 1;');
  expect(tabs).toContain('<If when={mounted(0)}><View class="flex-1 flex-col" style={{ display: shown(0) ? \'flex\' : \'none\' }}');
  expect(tabs).toMatch(/<ProjectsHomeSurface\b[^>]*\bactive=\{active\(0\)\}/);
});

test('production project menu shares Web labels and icon order and preserves extra destinations', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  withProjectsNativeFixture(directory, 'home', (fixture: { directory: string; entry: string; host: string }) => {
    const steps = [
      'await app.waitFor("id:projects-menu-p");',
      'await app.press("id:projects-menu-p");',
      'await app.waitFor("id:projects-option-newWorktree");',
      'await app.waitFor("id:projects-project-actions-separated");',
      'const standard = app.layout("id:projects-project-actions-standard");',
      'const separated = app.layout("id:projects-project-actions-separated");',
      'const close = app.layout("id:projects-option-closeProject");',
      'expect(separated.y - (standard.y + standard.height)).toBe(20);',
      'expect(close).toMatchObject({ y: separated.y, height: separated.height });',
      'const labels = ["New Session", "New worktree", "Sync sessions", "Edit", "Worktrees", "Files", "Changes", "Close project"];',
      'const texts = app.texts(); for (let i = 1; i < labels.length; i++) expect(texts.indexOf(labels[i])).toBeGreaterThan(texts.indexOf(labels[i-1]));',
      'for (const icon of ["add", "node-tree", "refresh", "pencil-ai", "close", "folder", "git-branch"]) expect(app.shows(`id:projects-option-icon-${icon} >> nth=0`)).toBe(true);',
      'expect(app.shows("id:projects-menu-project-avatar")).toBe(true);',
      'expect(app.shows("id:projects-action-options-close")).toBe(true);',
      'await app.press("id:projects-action-options-close"); await app.waitFor("id:projects-action-options", {state: "gone"});',
    ].join('\n');
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', fixture.host], { cwd: fixture.directory, input: steps, encoding: 'utf8', timeout: 45000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}, 60000);

test('production project-tree session menu closes before dispatch and preserves grouped session actions', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  withProjectsNativeFixture(directory, 'home', fixture => {
    const steps = [
      'const running = "id:project-session-menu-projects_session >> nth=0";',
      'await app.waitFor(running); await app.press(running); await app.waitFor("id:projects-session-option-stop");',
      'expect(app.enabled("id:projects-session-option-refreshTranscript")).toBe(false);',
      'expect(app.shows("id:projects-session-option-archive")).toBe(false);',
      'await app.press("id:projects-session-options-close"); await app.waitFor("id:projects-session-actions-sheet", {state: "gone"});',
      'const trigger = "id:project-session-menu-fixture_extra_1";',
      'await app.waitFor(trigger); await app.press(trigger);',
      'await app.waitFor("id:projects-session-actions-standard"); await app.waitFor("id:projects-session-actions-separated");',
      'for (const id of ["pin", "toggleRead", "rename", "refreshTranscript", "archive", "delete"]) expect(app.shows(`id:projects-session-option-${id}`)).toBe(true);',
      'expect(app.shows("id:projects-session-option-stop")).toBe(false);',
      'await app.press("id:projects-session-options-close"); await app.waitFor("id:projects-session-actions-sheet", {state: "gone"});',
      'expect(app.shows("id:projects-rename-input")).toBe(false);',
      'await app.press(trigger); await app.waitFor("id:projects-session-option-rename");',
      'await app.setLifecycle("background"); await app.waitFor("id:projects-session-actions-sheet", {state: "gone"});',
      'await app.setLifecycle("active"); expect(app.shows("id:projects-rename-input")).toBe(false);',
      'await app.waitFor(trigger);',
      'await app.press(trigger); await app.press("id:projects-session-option-rename");',
      'await app.waitFor("id:projects-rename-input"); expect(app.shows("id:projects-rename-save")).toBe(true); expect(app.shows("id:projects-session-actions-sheet")).toBe(false);',
    ].join('\n');
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', fixture.host], { cwd: fixture.directory, input: steps, encoding: 'utf8', timeout: 45000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}, 60000);

function outerTest(steps: string[]) {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  withProjectsNativeFixture(directory, 'outer', (fixture: { directory: string; entry: string; host: string }) => {
    // Model artwork imported by the project picker must stay inside the NSH app root.
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'projects-outer.fixture.tsx', '--web-host', fixture.host], { cwd: directory, input: steps.join('\n'), encoding: 'utf8', timeout: 45000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}

test('native project clone keeps input after registry conflict and retry does not clone twice', () => {
  outerTest([
    'await app.press("id:fixture-directory");',
    'await app.waitFor("id:projects-directory-path");',
    'await app.clear("id:projects-directory-path");',
    'await app.type("id:projects-directory-path", "/workspace/new-repo");',
    'expect(app.value("id:projects-directory-path")).toBe("/workspace/new-repo");',
    'await app.press("id:projects-directory-mode-toggle");',
    'await app.waitFor("id:projects-clone-url");',
    'await app.type("id:projects-clone-url", "https://repo.example/team/repo");',
    'const input = app.value("id:projects-clone-url");',
    'await app.press("id:projects-directory-submit");',
    'await app.waitFor("text:Error: HTTP 409: Fixture registry conflict");',
    'expect(app.value("id:projects-clone-url")).toBe(input);',
    'await app.press("id:projects-directory-submit");',
    'await app.waitFor("text:Draft: /workspace/new-repo");',
    'await app.back();',
    'await app.waitFor("id:fixture-directory");',
  ]);
}, 60000);

test('native project homepage sheet registers ordered member directories and a blank workspace on the current Host', () => {
  outerTest([
    'const sheet = "id:projects-home-options-sheet";',
    'const toggle = "id:projects-directory-workspace-toggle";',
    'const name = "id:projects-directory-workspace-name";',
    'const submit = "id:projects-directory-submit";',
    'await app.press("id:fixture-workspace-sheet"); await app.waitFor(sheet);',
    'await app.press(toggle); await app.waitFor(name);',
    'expect(app.shows("id:projects-directory-mode-toggle")).toBe(false);',
    'await app.press(submit); await app.waitFor("text:Enter a workspace name.");',
    'await app.type(name, "Combined");',
    'for (const dir of ["focus", "second", "third"]) await app.press(`id:projects-directory-stage:/workspace/${dir}`);',
    'await app.press("id:projects-directory-unstage:/workspace/focus");',
    'await app.waitFor("text:second · Primary");',
    'await app.press(submit);',
    'await app.waitFor(sheet, {state: "gone"}); await app.waitFor("text:Draft: Combined | /workspace/second | 2");',
    'await app.back(); await app.waitFor("id:fixture-workspace-sheet");',
    'await app.press("id:fixture-workspace-sheet"); await app.waitFor(sheet);',
    'await app.press(toggle); await app.waitFor(name); await app.type(name, "Blank");',
    'await app.press(submit);',
    'await app.waitFor(sheet, {state: "gone"}); await app.waitFor("text:Draft: Blank | /host/workspaces/ws_blank | 0");',
  ]);
}, 60000);

test('native global search isolates content failure, retries and forwards the exact message anchor', () => {
  outerTest([
    'await app.press("id:fixture-search");',
    'await app.waitFor("id:projects-global-search");',
    'await app.type("id:projects-global-search", "Native");',
    'await app.waitFor("text:Message search could not load. Other results are still shown.");',
    'await app.waitFor("text:Native global title hit");',
    'await app.waitFor("text:src/native.ts");',
    'await app.press("id:projects-search-retry");',
    'await app.waitFor("text:Assistant: Native body match");',
    'await app.press("id:projects-search-message:fixture-session:fixture-message");',
    'await app.waitFor("text:fixture-session:fixture-message");',
    'await app.back();',
    'await app.back();',
    'await app.waitFor("id:fixture-search");',
  ]);
}, 60000);
