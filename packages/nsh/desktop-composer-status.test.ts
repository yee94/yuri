import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { prepareChangesEngineDriver } from './tests/chat-changes-engine-driver';

const directory = path.dirname(fileURLToPath(import.meta.url));
function run(steps: string[]) {
  const driver = prepareChangesEngineDriver(directory, 'desktop-composer-status-fixture.tsx', steps);
  try {
    const fixture = driver.bundleHost('tests/desktop-composer-status-host.js');
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', driver.testFile, '--web-host', fixture], { cwd: directory, encoding: 'utf8', timeout: 60_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { driver.dispose(); }
}

test('desktop composer status opens one popover at a time and sends a file to the owning repo diff tab', () => {
  run([
    'await app.waitFor("id:desktop-composer-changes >> text:2 files");',
    'await app.waitFor("id:desktop-composer-changes >> text:+6");',
    'await app.waitFor("id:desktop-composer-changes >> text:−2");',
    'await app.waitFor("id:desktop-composer-tasks >> text:1/3");',
    'expect(app.shows("id:desktop-composer-changes-list")).toBe(false);',
    'expect(app.shows("id:composer-tasks-list")).toBe(false);',
    'await app.press("id:desktop-composer-tasks");',
    'await app.waitFor("text:popover:tasks");',
    'await app.waitFor("id:composer-tasks-list >> text:Run the checks");',
    'await app.press("id:desktop-composer-changes");',
    'await app.waitFor("text:popover:changes");',
    'await app.waitFor("id:desktop-composer-repo-header-/root/one");',
    'await app.waitFor("id:desktop-composer-repo-header-/root/two");',
    'await app.waitFor("id:desktop-composer-change-one/same.ts");',
    'await app.waitFor("id:desktop-composer-change-two/same.ts");',
    'await app.press("id:desktop-composer-repo-header-/root/one");',
    'await app.waitUntil(() => !app.shows("id:desktop-composer-change-one/same.ts"));',
    'expect(app.shows("id:desktop-composer-change-two/same.ts")).toBe(true);',
    'await app.press("id:desktop-composer-repo-header-/root/one");',
    'await app.waitFor("id:desktop-composer-change-one/same.ts");',
    'expect(app.shows("id:composer-tasks-list")).toBe(false);',
    'await app.press("id:desktop-composer-change-two/same.ts");',
    'await app.waitFor("text:popover:none");',
    'await app.waitFor("text:tabs:file-diff:/root/two:same.ts:u");',
    'await app.waitUntil(() => !app.shows("id:desktop-composer-changes-list"));',
  ]);
}, 75_000);

test('desktop composer status leaves no row once tasks finish and the tree is clean', () => {
  run([
    'await app.waitFor("id:desktop-composer-tasks");',
    'await app.press("id:desktop-composer-tasks");',
    'await app.waitFor("text:popover:tasks");',
    'await app.press("id:fixture-finish-tasks");',
    'await app.waitFor("text:popover:none");',
    'await app.waitUntil(() => !app.shows("id:desktop-composer-tasks"));',
    'expect(app.shows("id:desktop-composer-status-row")).toBe(true);',
    'await app.press("id:fixture-clean-repo");',
    'await app.waitUntil(() => !app.shows("id:desktop-composer-status-row"));',
  ]);
}, 75_000);

test('desktop composer status re-reads Git after a settled turn, a diff tab write and a Changes sheet write', () => {
  run([
    'await app.waitFor("id:desktop-composer-changes >> text:2 files");',
    'await app.press("id:fixture-add-file");',
    'await app.press("id:fixture-turn");',
    'await app.wait(100);',
    'expect(app.shows("id:desktop-composer-changes >> text:2 files")).toBe(true);',
    'await app.press("id:fixture-turn");',
    'await app.waitFor("id:desktop-composer-changes >> text:3 files");',
    'await app.press("id:fixture-add-file");',
    'await app.press("id:fixture-bump");',
    'await app.waitFor("id:desktop-composer-changes >> text:4 files");',
    'await app.press("id:desktop-composer-changes");',
    'await app.press("id:desktop-composer-changes-commit");',
    'await app.waitFor("id:native-changes-sheet");',
    'await app.waitUntil(() => app.shows("id:changes-stage-same.ts") && app.enabled("id:changes-stage-same.ts"));',
    'await app.press("id:changes-stage-same.ts");',
    'await app.waitFor("id:desktop-composer-changes >> text:5 files");',
  ]);
}, 75_000);

test('the Git sidebar can write right after the composer cached the same directory', () => {
  run([
    'await app.waitFor("id:desktop-composer-changes >> text:2 files");',
    'await app.press("id:fixture-git-sidebar");',
    'await app.waitUntil(() => app.shows("id:changes-stage-same.ts") && app.enabled("id:changes-stage-same.ts"));',
  ]);
}, 75_000);

test('desktop composer status insets horizontally while the docked queue tray is open', () => {
  run([
    'await app.waitFor("id:desktop-composer-changes");',
    'await app.waitFor("id:desktop-composer-tasks");',
    'const rowBefore = app.layout("id:desktop-composer-status-row");',
    'const changesBefore = app.layout("id:desktop-composer-changes");',
    'const tasksBefore = app.layout("id:desktop-composer-tasks");',
    'expect(changesBefore.x - rowBefore.x).toBe(8);',
    'expect((rowBefore.x + rowBefore.width) - (tasksBefore.x + tasksBefore.width)).toBe(8);',
    'await app.press("id:fixture-tray");',
    'await app.waitUntil(() => app.layout("id:desktop-composer-changes").x - app.layout("id:desktop-composer-status-row").x === 20);',
    'const rowOpen = app.layout("id:desktop-composer-status-row");',
    'const tasksOpen = app.layout("id:desktop-composer-tasks");',
    'expect(rowOpen.width).toBe(rowBefore.width);',
    'expect((rowOpen.x + rowOpen.width) - (tasksOpen.x + tasksOpen.width)).toBe(20);',
    'await app.press("id:fixture-tray");',
    'await app.waitUntil(() => app.layout("id:desktop-composer-changes").x - app.layout("id:desktop-composer-status-row").x === 8);',
  ]);
}, 75_000);

test('Git sidebar and composer status refresh cleanly after an external commit and render the clean illustration', () => {
  run([
    'await app.waitFor("id:desktop-composer-changes >> text:2 files");',
    'await app.press("id:fixture-git-sidebar");',
    'await app.waitUntil(() => app.shows("id:changes-stage-same.ts"));',
    'await app.press("id:fixture-commit-external");',
    'await app.press("id:fixture-revalidate");',
    'await app.waitUntil(() => !app.shows("id:desktop-composer-changes"));',
    'await app.waitFor("id:changes-clean-empty");',
    'expect(app.shows("id:changes-clean-empty-artwork")).toBe(true);',
    'await app.waitFor("id:changes-clean-empty >> text:Working tree clean");',
    'await app.waitFor("id:changes-clean-empty >> text:All changes have been committed");',
  ]);
}, 75_000);

test('multi-repo Git sidebar renders independent collapsible fixed repo sections and routes file diffs to the owning repo', () => {
  run([
    'await app.waitFor("id:desktop-composer-changes >> text:2 files");',
    'await app.press("id:fixture-git-sidebar-multi");',
    'await app.waitFor("id:desktop-git-multi-repo");',
    'await app.waitFor("id:git-repo-header-/root/one");',
    'await app.waitFor("id:git-repo-header-/root/two");',
    // Primary repo starts expanded while secondary repo stays collapsed and pinned at the bottom.
    'await app.waitFor("id:git-repo-body-/root/one >> id:changes-working-same.ts");',
    'expect(app.shows("id:git-repo-body-/root/two")).toBe(false);',
    // Expand the second repo independently: both stay expanded; first repo collapses its commit dock to a compact bar.
    'await app.press("id:git-repo-header-/root/two");',
    'await app.waitFor("id:git-repo-body-/root/two >> id:changes-working-same.ts");',
    'expect(app.shows("id:git-repo-body-/root/one")).toBe(true);',
    'await app.waitFor("id:git-repo-body-/root/one >> id:changes-commit-collapsed-bar");',
    'await app.waitFor("id:git-repo-body-/root/two >> id:changes-commit-card");',
    // Clicking a file in the second repo opens its diff tab under /root/two.
    'await app.press("id:git-repo-body-/root/two >> id:changes-working-same.ts");',
    'await app.waitFor("text:tabs:file-diff:/root/two:same.ts:u");',
    // Collapsing the first repo keeps the second repo expanded and pinned below the first header.
    'await app.press("id:git-repo-header-/root/one");',
    'await app.waitUntil(() => !app.shows("id:git-repo-body-/root/one"));',
    'expect(app.shows("id:git-repo-body-/root/two")).toBe(true);',
    'const headerOne = app.layout("id:git-repo-header-/root/one");',
    'const headerTwo = app.layout("id:git-repo-header-/root/two");',
    'expect(headerOne.height).toBeGreaterThan(0);',
    'expect(headerTwo.y).toBeGreaterThanOrEqual(headerOne.y + headerOne.height - 1);',
  ]);
}, 75_000);
