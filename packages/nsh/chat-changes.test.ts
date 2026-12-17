import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { prepareChangesEngineDriver } from './tests/chat-changes-engine-driver';

const directory = path.dirname(fileURLToPath(import.meta.url));
function run(entry: string, host: string, steps: string[], options?: Parameters<typeof prepareChangesEngineDriver>[3]) {
  const driver = prepareChangesEngineDriver(directory, entry, steps, options);
  try {
    const fixture = driver.bundleHost(host);
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', driver.testFile, '--web-host', fixture], { cwd: directory, encoding: 'utf8', timeout: 60_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { driver.dispose(); }
}

test.each([['docs/笔记.md', '/workspace/project/docs/笔记.md', 'ios'], ['../docs/笔记.md', '/workspace/docs/笔记.md', 'ios'], ['../docs/笔记.md', '/workspace/docs/笔记.md', 'android']])('batch edit opens the selected Markdown preview for %s at %s on %s', (file, absolute, os) => {
  run('MobileApp.tsx', 'tests/batch-changes-host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("text:Processed");',
    'await app.press("text:Processed");',
    'await app.press("text:1 edit");',
    'await app.waitFor("id:tool-expand-batch");',
    'await app.press("id:tool-expand-batch");',
    `await app.press("id:changes-history-file-${file}");`,
    'await app.waitFor("id:changes-native-diff");',
    'expect(app.shows("id:changes-wrap")).toBe(false);',
    'expect(app.shows("id:changes-layout")).toBe(false);',
    'await app.press("id:changes-open-preview");',
    'await app.waitUntil(() => !app.shows("id:native-changes-sheet"));',
    'await app.waitFor("id:resource-markdown-save");',
    `await app.waitFor("text:Preview ${absolute}");`,
  ], { fixedNavigationBack: os === 'ios', android: os === 'android' });
}, 75_000);

test('iOS navigation keeps the Changes sheet mounted after opening a file from a settled turn', () => {
  run('MobileApp.tsx', 'tests/turn-changes-ready-host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitUntil(() => app.enabled("id:turn-change-file-src/alpha.ts"));',
    'await app.press("id:turn-change-file-src/alpha.ts");',
    'await app.waitFor("text:HISTORICAL_CHANGE");',
    'await app.press("id:changes-back");',
    'await app.waitFor("id:changes-history-file-src/beta.ts");',
    'await app.press("id:changes-history-file-src/beta.ts");',
    'await app.waitFor("text:HISTORICAL_CHANGE");',
    'await app.press("id:changes-close");',
    'await app.waitUntil(() => !app.shows("id:native-changes-sheet"));',
    'await app.press("id:turn-change-file-src/alpha.ts");',
    'await app.waitFor("text:HISTORICAL_CHANGE");',
  ], { fixedNavigationBack: true });
}, 75_000);

test.each(['macos', 'ios'])('Changes sheet and failed refresh leave the %s transcript viewport unchanged', os => {
  run('changes-layout-fixture.tsx', 'tests/chat-changes-host.js', [
    'await app.waitFor("text:300 files");',
    'await app.wait(50);',
    'const height = () => app.texts().find(value => value.startsWith("viewport:"));',
    'const before = height();',
    'expect(before === undefined || before === "viewport:0").toBe(false);',
    'expect(app.shows("id:composer-changed-files")).toBe(false);',
    'expect(app.shows("id:composer-change-neutral-0.txt")).toBe(false);',
    'await app.press("id:composer-changes");',
    'await app.waitFor("id:composer-changes-summary >> text:+300");',
    'await app.waitFor("id:composer-changes-summary >> text:−2");',
    'await app.waitFor("id:composer-change-neutral-0.txt >> text:+1");',
    'await app.waitFor("id:composer-change-neutral-0.txt >> text:−2");',
    'await app.waitFor("text:Failed to refresh repository");',
    'expect(app.texts().join("\\n")).not.toMatch(/Neutral status offline/);',
    'await app.scroll("id:composer-changes-list", 16000);',
    'await app.waitFor("id:composer-change-neutral-299.txt");',
    'await app.wait(50);',
    'expect(height()).toBe(before);',
    'await app.press("id:composer-changes-close");',
    'await app.waitUntil(() => !app.shows("id:composer-changed-files"));',
    'await app.wait(50);',
    'expect(height()).toBe(before);',
    'expect(app.shows("id:composer-changed-files")).toBe(false);',
    'expect(app.shows("id:composer-change-neutral-0.txt")).toBe(false);',
  ], { fixedNavigationBack: os === 'ios' });
}, 75_000);

test('isolated workspace actions preserve failed commit input and require revert confirmation', () => {
  run('chat-changes-test-app.tsx', 'chat-changes-actions-fixture-host.js', [
      'await app.press("id:changes-fixture-workspace");',
      'await app.waitFor("text:fixture-branch");',
      'await app.waitFor("id:changes-stage-folder/a.ts");',
      'await app.press("id:changes-stage-folder/a.ts");',
      'await app.waitFor("text:Unavailable");',
      'expect(app.texts().join("\\n")).not.toMatch(/Fake stage failure/);',
      'expect(app.shows("id:changes-working-folder/a.ts")).toBe(true);',
      'await app.press("id:changes-stage-folder/a.ts");',
      'await app.waitFor("id:changes-staged-folder/a.ts");',
      'await app.type("id:changes-commit-message", "Exact fixture commit");',
      'await app.press("id:changes-commit");',
      'await app.waitFor("text:Unavailable");',
      'expect(app.texts().join("\\n")).not.toMatch(/Fake commit failure/);',
      'expect(app.value("id:changes-commit-message")).toBe("Exact fixture commit");',
      'await app.press("id:changes-commit");',
      'await app.waitUntil(() => !app.shows("id:changes-staged-folder/a.ts"));',
      'expect(app.value("id:changes-commit-message")).toBe("");',
      'app.onDialog(() => "Cancel");',
      'await app.press("id:changes-revert-folder/b.ts");',
      'expect(app.dialogs().at(-1).title).toBe("Revert all changes?");',
      'expect(app.shows("id:changes-working-folder/b.ts")).toBe(true);',
      'app.onDialog(() => "Revert all");',
      'await app.press("id:changes-revert-folder/b.ts");',
      'await app.waitFor("text:Working tree clean, no changes to display");',
      'await app.press("id:changes-close");',
      'await app.waitUntil(() => !app.shows("id:native-changes-sheet"));',
    ]);
}, 75_000);

test('multi-directory workspace and composer keep same-path diffs, preview and staging in the owning repo', () => {
  run('chat-changes-test-app.tsx', 'chat-changes-actions-fixture-host.js', [
    'await app.press("id:changes-fixture-multi");',
    'await app.waitFor("text:2 files");',
    'await app.press("id:composer-changes");',
    'await app.waitFor("id:composer-change-one/same.ts");',
    'await app.press("id:composer-change-two/same.ts");',
    'await app.waitFor("text:SECOND_REPO_WORKING");',
    'await app.press("id:changes-open-preview");',
    'await app.waitFor("text:preview:/root/two:same.ts");',
    'await app.press("id:changes-fixture-multi-workspace");',
    'await app.waitFor("text:branch-one");',
    'await app.press("id:changes-working-same.ts");',
    'await app.waitFor("text:FIRST_REPO");',
    'await app.press("id:changes-back");',
    'await app.press("id:changes-repo-/root/two");',
    'await app.waitFor("text:branch-two");',
    'await app.press("id:changes-stage-same.ts");',
    'await app.waitFor("id:changes-staged-same.ts");',
    'await app.press("id:changes-staged-same.ts");',
    'await app.waitFor("text:SECOND_REPO_STAGED");',
    'await app.press("id:changes-back");',
    'await app.press("id:changes-repo-/root/one");',
    'await app.press("id:changes-working-same.ts");',
    'await app.waitFor("text:FIRST_REPO");',
  ]);
}, 75_000);

test('isolated Changes native sheet retains draft, failed authority and separate staged/history diff', () => {
  run('chat-changes-test-app.tsx', 'chat-changes-fixture-host.js', [
      'await app.waitFor("text:300 files");',
      'expect(app.shows("id:composer-changed-files")).toBe(false);',
      'await app.type("id:changes-fixture-draft", "Fifty native input characters must not refresh Git status");',
      'expect(app.shows("id:composer-changed-files")).toBe(false);',
      'await app.press("id:composer-changes");',
      'await app.waitFor("text:Failed to refresh repository");',
      'expect(app.texts().join("\\n")).not.toMatch(/Neutral status offline/);',
      'expect(app.shows("text:300 files")).toBe(true);',
      'await app.press("id:composer-changes-expanded-retry");',
      'await app.waitUntil(() => !app.shows("text:Failed to refresh repository"));',
       'await app.press("id:composer-change-a.ts");',
       'await app.waitFor("id:native-changes-sheet");',
       'expect(app.shows("id:composer-changed-files")).toBe(false);',
      'await app.waitFor("id:changes-native-diff");',
      'await app.waitFor("text:WORKING_ONLY");',
      'await app.press("id:changes-back");',
      'await app.waitFor("id:changes-working-a.ts");',
      'await app.press("id:changes-working-a.ts");',
      'await app.waitFor("id:changes-diff-unavailable");',
      'await app.waitFor("text:Failed to load diff");',
      'expect(app.shows("text:HTTP 503: Neutral diff offline")).toBe(false);',
      'await app.press("id:changes-diff-refresh");',
      'await app.waitUntil(() => !app.shows("id:changes-diff-unavailable"));',
      'await app.waitFor("text:WORKING_ONLY");',
      'await app.press("id:changes-back");',
      'await app.waitFor("id:changes-staged-a.ts");',
      'await app.press("id:changes-staged-a.ts");',
      'await app.waitFor("text:STAGED_ONLY");',
      'await app.press("id:changes-close");',
      'await app.waitUntil(() => !app.shows("id:native-changes-sheet"));',
      'expect(app.value("id:changes-fixture-draft")).toBe("Fifty native input characters must not refresh Git status");',
        'await app.press("id:changes-fixture-history");',
        'await app.press("id:changes-history-file-large.ts");',
        'await app.waitFor("id:changes-diff-too-large");',
        'expect(app.shows("id:changes-native-diff")).toBe(false);',
        'await app.press("id:changes-back");',
        'await app.waitFor("text:history.ts");',
       'await app.press("text:history.ts");',
      'await app.waitFor("text:HISTORICAL_ONLY");',
      'expect(app.shows("text:WORKING_ONLY")).toBe(false);',
      'await app.press("id:changes-back");',
      'await app.press("text:thin.ts");',
      'await app.waitFor("id:file-preview-unavailable-artwork");',
      'await app.waitFor("text:No diff was recorded for this file.");',
      'expect(app.shows("text:Historical diff body unavailable")).toBe(false);',
      'expect(app.shows("id:changes-diff-refresh")).toBe(false);',
      'expect(app.shows("text:WORKING_ONLY")).toBe(false);',
      'await app.press("id:changes-close");',
      'await app.waitUntil(() => !app.shows("id:native-changes-sheet"));',
    ]);
}, 75_000);
