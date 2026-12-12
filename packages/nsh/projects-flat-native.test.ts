import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { projectHomeDensityGeometry, projectHomeGeometry } from './projects-presentation';
import { withProjectsNativeFixture } from './tests/projects-native-runner.js';

test('the native file tree shows an external worktree branch before opening the chat', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  withProjectsNativeFixture(root, 'home', fixture => {
    const host = path.join(fixture.directory, 'checkout-host.js');
    const source = readFileSync(fixture.host, 'utf8').replace(/\bcreateHost\b/g, 'createOriginalHost');
    writeFileSync(host, `${source}
      export function createHost(player) {
        const original = createOriginalHost(player);
        return { call(name, input) {
          if (input.path?.startsWith('/api/git/worktrees')) throw new Error('Unexpected worktree enumeration');
          const result = original.call(name, input);
          if (input.path === '/api/yuri/session-index' && result.status === 200) {
            const tree = result.body.directories.find(entry => entry.directory === '/linked/first');
            Object.assign(tree, { checkout: { path: '/linked/first', linked: true, branch: 'native-actual-branch' } });
            tree.sessions[0].metadata = { yuri: { workspaceId: 'p' } };
          }
          return result;
        } };
      }
    `);
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', host], {
      cwd: fixture.directory, encoding: 'utf8', timeout: 45_000,
      input: [
        'await app.setViewport(402, 874);',
        'await app.waitFor("id:projects-more-/repo");',
        'await app.press("id:projects-more-/repo");',
        'await app.waitFor("id:project-session-branch-linked-session");',
        'expect(app.texts()).toContain("native-actual-branch · first");',
      ].join('\n'),
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr || result.stdout.slice(-6500)).toBe(0);
  });
});

test('a delayed release with slight finger drift still opens the project session', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  withProjectsNativeFixture(root, 'home', fixture => {
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', fixture.host], {
      cwd: fixture.directory, encoding: 'utf8', timeout: 45_000,
      input: [
        'const row = "id:project-session-fixture_extra_1";',
        'await app.waitFor(row);',
        'await app.dragAndHold(row, { x: 1, y: 2 }, { hold: 420 });',
        'expect(app.shows("id:projects-session-drag-overlay-/repo")).toBe(false);',
        'await app.drop();',
        'await app.waitUntil(() => app.texts().filter(t => t === "Extra fixture row 1").length === 2);',
      ].join('\n'),
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}, 60_000);

test('the native project card lays out primary, attached and worktree roots in one paged group', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  withProjectsNativeFixture(root, 'home', fixture => {
    const entry = readFileSync(path.join(root, 'projects-native.fixture.tsx'), 'utf8')
      .replace(/from '(\.\/[^']+)'/g, (_, specifier: string) => `from ${JSON.stringify(path.resolve(root, specifier))}`)
      .replace('app, captureHostRequest, observeRuntime', 'app, captureHostRequest, loadConnections, observeRuntime')
      .replace("name: 'Native projects fixture', path: '/repo'", "name: 'Native projects fixture', path: '/repo', paths: ['/repo', '/attached']")
      .replace('  const settleAudit =', '  const mounted = signal(true);\n  const settleAudit =')
      .replace('<Text>{audit()}</Text>', `
        <Button testID="fixture-remount-projects" onPress={() => mounted.set(!mounted())}><Text>Remount Projects</Text></Button>
        <Button testID="fixture-replace-projects-host" onPress={async () => {
          const projects = app.projects();
          mounted.set(false);
          await captureHostRequest()('/fixture/select-projects-replacement');
          await loadConnections({ forceReconnect: true });
          app.projects.set(projects);
          mounted.set(true);
        }}><Text>Replace Projects Host</Text></Button>
        <Text>{audit()}</Text>
      `)
      .replace('<ProjectsHome active=', '<If when={mounted()}><ProjectsHome active=')
      .replace(']} />', ']} /></If>');
    writeFileSync(path.join(fixture.directory, fixture.entry), entry);
    const host = path.join(fixture.directory, 'multi-directory-host.js');
    const hostSource = readFileSync(fixture.host, 'utf8').replace(/\bcreateHost\b/g, 'createOriginalHost');
    writeFileSync(host, `${hostSource}
      export function createHost(player) {
        const original = createOriginalHost(player);
        const attached = { id: 'attached-session', title: 'Attached directory session', location: { directory: '/attached' }, time: { updated: Date.now() - 10000 } };
        const archived = [];
        let replaced = false;
        return { call(name, input) {
          if (input.path === '/fixture/select-projects-replacement') { replaced = true; return { status: 200, body: true }; }
          if (name === 'connection.list' && replaced) {
            const snapshot = original.call(name, input);
            snapshot.connections[0].authorizationID = 'projects-replacement-authorization';
            return snapshot;
          }
          if (input.path === '/fixture/projects-read-count') return { status: 200, body: 'Archive writes: ' + archived.join(',') };
          if (input.path === '/api/session?parentID=attached-session&limit=50&order=desc') return { status: 200, body: { data: [] } };
          if (input.path === '/api/yuri/sessions/attached-session/archive' && input.method === 'PUT') {
            if (input.body.directory !== '/attached' || !input.body.archivedAt) throw new Error('Archive must use actual session directory');
            archived.push('attached-session');
            return { status: 200, body: { session: { ...attached, time: { ...attached.time, archived: input.body.archivedAt } } } };
          }
          if (input.path === '/api/form?location%5Bdirectory%5D=%2Frepo') return { status: 200, body: { data: [{ id: 'fixture-question', sessionID: 'fixture_extra_1', metadata: { kind: 'question' }, title: 'Question', fields: [] }] } };
          if (input.path === '/api/permission/request?location%5Bdirectory%5D=%2Frepo') return { status: 200, body: { data: [{ id: 'fixture-permission', sessionID: 'fixture_extra_0', action: 'edit' }] } };
          const result = original.call(name, input);
          if (input.path === '/api/yuri/session-index' && result.status === 200) {
            result.body.directories.push({
              directory: '/attached', hasMore: false,
              sessions: archived.length ? [] : [attached],
            });
          }
          return result;
        } };
      }
    `);
    const script = [
      'await app.setViewport(402, 874);',
      'await app.waitFor("id:project-session-attached-session");',
      'expect(app.shows("id:project-session-branch-attached-session")).toBe(false);',
      'const runningTitles = () => app.texts().filter(text => text === "Native projects conversation").length;',
      'const beforeHold = runningTitles();',
      'await app.longPress("id:project-session-projects_session >> nth=0");',
      'expect(app.dialogs()).toHaveLength(0); expect(runningTitles()).toBe(beforeHold);',
      'await app.dragAndHold("id:project-session-attached-session", { x: 0, y: 5 }, { hold: 400 });',
      'await app.waitFor("id:projects-session-drag-overlay-/repo");',
      'await app.drop();',
      'await app.waitFor("id:projects-session-drag-overlay-/repo", { state: "gone" });',
      'expect(app.dialogs()).toHaveLength(0); expect(app.texts()).not.toContain("/attached");',
      'await app.press("id:project-session-menu-attached-session");',
      'await app.waitFor("id:projects-session-option-archive");',
      'expect(app.dialogs()).toHaveLength(0);',
      'await app.press("id:projects-session-options-close");',
      'await app.waitFor("id:projects-session-option-archive", {state:"gone"});',
      'await app.drag("id:project-session-attached-session", { x: -100, y: 0 });',
      'expect(app.texts()).toContain("Pin");',
      'expect(app.texts()).toContain("Archive");',
      'await app.press("id:project-session-attached-session");',
      'expect(app.texts()).not.toContain("/attached");',
      'await app.press("id:project-session-attached-session");',
      'expect(app.texts()).toContain("/attached");',
      'await app.longPress("id:projects-toggle-p");',
      'await app.waitFor("id:projects-option-newWorktree");',
      'await app.press("id:projects-action-options-close");',
      'await app.waitFor("id:project-session-attached-session");',
      'await app.press("id:project-session-menu-projects_session");',
      'await app.press("id:projects-session-option-pin");',
      'await app.waitFor("id:projects-pinned-card");',
      'await app.press("id:projects-toggle-p");',
      'await app.waitFor("id:project-session-attached-session", { state: "gone" });',
      'const collapseKey = "yuri.mobile.project-collapse:" + encodeURIComponent(JSON.stringify(["fixture", "projects-fixture-authorization"]));',
      'await app.waitUntil(() => app.storage()[collapseKey] === "[\\"p\\"]");',
      'await app.press("id:fixture-remount-projects"); await app.waitFor("id:projects-toggle-p", {state:"gone"});',
      'await app.press("id:fixture-remount-projects"); await app.waitFor("id:projects-toggle-p");',
      'await app.waitFor("id:projects-pinned-card");',
      'expect(app.shows("id:project-session-attached-session")).toBe(false);',
      'await app.press("id:projects-toggle-p");',
      'await app.waitFor("id:project-session-attached-session");',
      'await app.press("id:project-session-menu-projects_session >> nth=0");',
      'await app.press("id:projects-session-option-pin");',
      'await app.waitFor("id:projects-pinned-card", {state:"gone"});',
      'await app.press("id:projects-more-/repo");',
      'await app.waitFor("id:project-session-branch-linked-session");',
      'const fewer = app.layout("id:projects-fewer-/repo"), more = app.layout("id:projects-more-/repo");',
      'expect(Math.abs(fewer.height - more.height) <= 1).toBe(true);',
      'expect(more.y - fewer.y).toBe(fewer.height);',
      'expect(app.texts()).toContain("native-first-branch · first");',
      'expect(app.shows("id:project-worktree-/linked/first")).toBe(false);',
      'await app.press("id:project-session-linked-session");',
      'expect(app.texts()).toContain("/linked/first");',
      'for (const [id, status] of [["projects_session", "running"], ["fixture_extra_0", "permission"], ["fixture_extra_1", "question"]]) {',
      '  await app.waitFor(`id:projects-indicator-${id}-${status}${id === "projects_session" ? " >> nth=0" : ""}`);',
      '  const row = `id:project-session-${id}${id === "projects_session" ? " >> nth=0" : ""}`;',
      '  await app.drag(row, { x: -295, y: 0 });',
      '  expect(app.texts()).toContain("Pin"); expect(app.texts()).not.toContain("Archive");',
      '  await app.press(row);',
      '}',
      'await app.dragAndHold("id:project-session-attached-session", { x: -295, y: 0 });',
      'expect(app.shows("id:projects-session-drag-overlay-/repo")).toBe(false);',
      'expect(app.shows("id:project-session-attached-session")).toBe(true);',
      'await app.drop();',
      'await app.waitFor("id:project-session-attached-session", { state: "gone" });',
      'await app.press("id:projects-archive-toast-secondary");',
      'await app.waitFor("id:projects-archive-toast", { state: "gone" });',
      'await app.press("id:fixture-projects-audit");',
      'await app.waitFor("text:Archive writes: attached-session");',
      'expect(app.texts()).toContain("Archive writes: attached-session");',
      'await app.press("id:projects-toggle-p");',
      'await app.waitFor("id:projects-session-group-/repo", {state:"gone"});',
      'await app.waitUntil(() => app.storage()[collapseKey] === "[\\"p\\"]");',
      'await app.press("id:fixture-replace-projects-host"); await app.waitFor("id:projects-session-group-/repo");',
      'await app.press("id:projects-toggle-p"); await app.waitFor("id:projects-session-group-/repo", {state:"gone"});',
      'const replacementKey = "yuri.mobile.project-collapse:" + encodeURIComponent(JSON.stringify(["fixture", "projects-replacement-authorization"]));',
      'await app.waitUntil(() => app.storage()[replacementKey] === "[\\"p\\"]");',
      'expect(app.storage()[collapseKey]).toBe("[\\"p\\"]");',
    ].join('\n');
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', host, '--trace'], {
      cwd: fixture.directory, input: script, encoding: 'utf8', timeout: 45000, maxBuffer: 8 * 1024 * 1024,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr || result.stdout.slice(-6500)).toBe(0);

    const ids = new Map<string, number>();
    const frames = new Map<number, { x: number; y: number; width: number; height: number }>();
    for (const line of (result.stdout + result.stderr).split('\n')) {
      const id = /ViewProps \{ id: (\d+),.*test_id: Some\("([^"]+)"\)/.exec(line);
      if (id) ids.set(id[2], Number(id[1]));
      const frame = /Frame \{ id: (\d+), x: (-?[\d.]+), y: (-?[\d.]+), w: ([\d.]+), h: ([\d.]+)/.exec(line);
      if (frame) frames.set(Number(frame[1]), { x: Number(frame[2]), y: Number(frame[3]), width: Number(frame[4]), height: Number(frame[5]) });
    }
    const bounds = (key: string) => {
      const frame = frames.get(ids.get(key)!);
      expect(frame, key).toBeDefined();
      return frame!;
    };
    const geometry = projectHomeDensityGeometry(100, 'ios');
    const near = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);
    expect(bounds('projects-card-p').width).toBe(366);
    near(bounds('projects-toggle-p').height, geometry.headerHeight);
    near(bounds('projects-menu-p').width, geometry.action);
    near(bounds('projects-menu-p').height, geometry.action);
    near(bounds('project-session-attached-session').height, geometry.rowHeight);
    const branch = bounds('project-session-branch-linked-session');
    near(branch.y, projectHomeGeometry.sessionTitle.lineHeight + 2);
    near(branch.height, projectHomeGeometry.branch.lineHeight);
    near(bounds('project-session-linked-session').height, branch.y + branch.height + 2 * geometry.sessionMain.paddingVertical);
  });
}, 60000);
