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
    'await app.waitFor("id:desktop-composer-change-two/same.ts");',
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
